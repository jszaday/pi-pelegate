import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { FakeFreehandWeb } from "../../test/support/fake-freehand-web.ts";
import {
  FreehandWebClient,
  FreehandWebError,
  isLoopbackHost,
  parseServerLine,
  readEvents,
} from "./freehand-web-client.ts";

async function fixture(t: TestContext) {
  const web = await new FakeFreehandWeb().start();
  t.after(() => web.stop());
  const client = new FreehandWebClient({
    origin: web.origin,
    token: web.token,
    requestTimeoutMs: 2000,
  });
  return { web, client };
}

const rejects = async (promise: Promise<unknown>): Promise<FreehandWebError> => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof FreehandWebError, String(error));
    return error;
  }
  throw new assert.AssertionError({ message: "expected a rejection" });
};

test("parseServerLine reads the origin and token from FreeHand's first line", () => {
  const parsed = parseServerLine('{"url":"http://127.0.0.1:4242/?token=abc123","version":"1"}');
  assert.deepEqual(parsed, {
    ok: true,
    value: { origin: "http://127.0.0.1:4242", token: "abc123" },
  });
  const v6 = parseServerLine('{"url":"http://[::1]:4242/?token=abc123"}');
  assert.equal(v6.ok && v6.value.origin, "http://[::1]:4242");
});

test("parseServerLine refuses a non-loopback host, naming the cause and the action, without the token", () => {
  for (const host of ["192.168.1.5", "example.com", "0.0.0.0", "localhost"]) {
    const parsed = parseServerLine(`{"url":"http://${host}:1/?token=SECRETTOKEN"}`);
    assert.equal(parsed.ok, false, host);
    if (parsed.ok) continue;
    assert.match(parsed.message, /not a loopback address/);
    assert.match(parsed.message, /Action:/);
    assert.doesNotMatch(parsed.message, /SECRETTOKEN/);
  }
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("10.0.0.1"), false);
});

test("parseServerLine defends against a bad first line and never quotes it", () => {
  const cases = [
    "not json token=SECRETTOKEN",
    "[]",
    '{"nourl":"token=SECRETTOKEN"}',
    '{"url":"::: SECRETTOKEN"}',
    '{"url":"http://127.0.0.1:1/"}',
    '{"url":"https://127.0.0.1:1/?token=SECRETTOKEN"}',
  ];
  for (const line of cases) {
    const parsed = parseServerLine(line);
    assert.equal(parsed.ok, false, line);
    if (!parsed.ok) {
      assert.match(parsed.message, /Action:/, line);
      assert.doesNotMatch(parsed.message, /SECRETTOKEN/, line);
    }
  }
});

test("the client refuses to be built for a non-loopback origin", () => {
  assert.throws(
    () => new FreehandWebClient({ origin: "http://10.1.2.3:80", token: "t", requestTimeoutMs: 1 }),
    /not a loopback address.*Action:/s,
  );
});

test("requests carry the Bearer token and no Origin, and the server accepts them", async (t) => {
  const { web, client } = await fixture(t);
  const id = await client.createSession("/work");
  assert.equal(id, "sess-1");
  assert.equal(await client.postMessage(id, "hello", "steer"), "started");
  assert.equal(web.messages[0]!.text, "hello");
  assert.equal(web.messages[0]!.mode, "steer");
  assert.equal(web.messages[0]!.headers.origin, undefined);
  web.busy = true;
  assert.equal(await client.postMessage(id, "more"), "queued");
  await client.interrupt(id);
  assert.deepEqual(web.interrupts, [id]);
});

test("a rejected token is a 403, not retryable, and the error holds neither token nor URL", async (t) => {
  const { web } = await fixture(t);
  const bad = new FreehandWebClient({
    origin: web.origin,
    token: "WRONGTOKEN",
    requestTimeoutMs: 2000,
  });
  const error = await rejects(bad.createSession("/work"));
  assert.equal(error.status, 403);
  assert.equal(error.retryable, false);
  assert.match(error.message, /rejected pelegate's token.*Action:/s);
  assert.doesNotMatch(error.message, /WRONGTOKEN|127\.0\.0\.1|token=/);
});

test("409 needs_trust is not retryable; a 409 busy session, 5xx and a network failure are", async (t) => {
  const { web, client } = await fixture(t);
  web.trust = null;
  const trust = await rejects(client.createSession("/work"));
  assert.equal(trust.code, "needs_trust");
  assert.equal(trust.retryable, false);
  assert.match(trust.message, /--trust/);
  web.trust = true;
  const id = await client.createSession("/work");
  web.messageScript = [409, 503];
  const busy = await rejects(client.postMessage(id, "x"));
  assert.equal(busy.retryable, true);
  assert.match(busy.message, /busy in another FreeHand window.*Action:/s);
  const server = await rejects(client.postMessage(id, "x"));
  assert.equal(server.retryable, true);
  assert.equal(server.status, 503);
  const origin = web.origin;
  await web.stop();
  const down = new FreehandWebClient({ origin, token: web.token, requestTimeoutMs: 2000 });
  const network = await rejects(down.postMessage(id, "x"));
  assert.equal(network.status, 0);
  assert.equal(network.retryable, true);
  assert.match(network.message, /could not be reached.*Action:/s);
  assert.doesNotMatch(network.message, new RegExp(web.token));
});

test("a request that gets no answer times out as a retryable failure", async (t) => {
  const { web } = await fixture(t);
  const quick = new FreehandWebClient({
    origin: web.origin,
    token: web.token,
    requestTimeoutMs: 100,
  });
  const id = await quick.createSession("/work");
  web.messageScript = ["hang"];
  const error = await rejects(quick.postMessage(id, "x"));
  assert.equal(error.retryable, true);
  assert.match(error.message, /no answer within 100 ms/);
});

test("a missing session is a 404, not retryable, with the action", async (t) => {
  const { client } = await fixture(t);
  const error = await rejects(client.postMessage("nope", "x"));
  assert.equal(error.status, 404);
  assert.equal(error.retryable, false);
  assert.match(error.message, /Action:/);
});

test("events yields the hello and later events, and ends when the server drops the stream", async (t) => {
  const { web, client } = await fixture(t);
  const id = await client.createSession("/work");
  const stream = await client.events(id);
  const first = await stream.next();
  assert.equal((first.value as { type: string }).type, "hello");
  web.emit({ type: "text", delta: "hi", seq: 1 });
  const second = await stream.next();
  assert.deepEqual(second.value, { type: "text", delta: "hi", seq: 1 });
  web.dropStreams();
  const end = await stream.next().catch(() => ({ done: true }));
  assert.equal(end.done, true);
});

const streamOf = (chunks: string[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });

test("readEvents handles CRLF split across chunks, comments, multi-line data and bad JSON", async () => {
  const events = [];
  for await (const event of readEvents(
    streamOf([
      ": ping\r\n\r\n",
      'id: 1\r\ndata: {"type":"a",',
      '"n":1}\r',
      "\n\r\n",
      "data: not json\n\n",
      'data: {"type":"b",\ndata: "n":2}\n\n',
      'data: {"type":"c"}',
    ]),
  ))
    events.push(event);
  assert.deepEqual(events, [
    { type: "a", n: 1 },
    { type: "b", n: 2 },
  ]);
});
