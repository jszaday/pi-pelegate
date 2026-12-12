import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock, type TestContext } from "node:test";
import type { ServedTool, ToolServer } from "../ports/tool-server.ts";
import {
  MAX_REQUEST_BYTES,
  parseResponse,
  TOOL_SOCKET_ENV,
  TOOL_TOKEN_ENV,
  ToolTransportError,
  type ToolResponse,
} from "./tool-protocol.ts";
import { startToolServer, toolSocketPath } from "./tool-server.ts";
import { callToolSocket } from "./tool-transport.ts";

/** A short temp root (a Unix socket path is limited to ~107 bytes); removed after the test. */
function tempRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "pgt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const echo = (calls: unknown[] = []): ServedTool => ({
  name: "echo",
  async call(args) {
    calls.push(args);
    return { text: `echo ${JSON.stringify(args)}`, isError: false };
  },
});

async function serve(
  t: TestContext,
  root: string,
  tools: readonly ServedTool[] = [echo()],
  sessionId = "session-a",
): Promise<ToolServer> {
  const server = await startToolServer({ dataRoot: root, sessionId, tools });
  t.after(() => server.close());
  return server;
}

const auth = (server: ToolServer) => server.env[TOOL_TOKEN_ENV]!;

/** Writes `bytes` to the socket and returns the raw reply text. */
function raw(path: string, bytes: string | Buffer, end = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(path);
    const chunks: Buffer[] = [];
    socket.on("connect", () => (end ? socket.end(bytes) : socket.write(bytes)));
    socket.on("data", (c: Buffer) => chunks.push(c));
    socket.on("error", reject);
    socket.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

test("round trip: a call reaches the tool with its args and the text comes back", async (t) => {
  const calls: unknown[] = [];
  const server = await serve(t, tempRoot(t), [echo(calls)]);
  const response = await callToolSocket(server.socketPath, {
    token: auth(server),
    tool: "echo",
    args: { a: 'it\'s "quoted" $HOME' },
  });
  assert.deepEqual(response, {
    ok: true,
    isError: false,
    text: 'echo {"a":"it\'s \\"quoted\\" $HOME"}',
  });
  assert.deepEqual(calls, [{ a: 'it\'s "quoted" $HOME' }]);
});

test("the socket is 0600 in a 0700 directory under the data root, and env names it", async (t) => {
  const root = tempRoot(t);
  const server = await serve(t, root);
  assert.equal(server.env[TOOL_SOCKET_ENV], server.socketPath);
  assert.match(server.env[TOOL_TOKEN_ENV]!, /^[0-9a-f]{64}$/);
  assert.equal(server.socketPath, toolSocketPath(root, "session-a"));
  assert.equal(statSync(server.socketPath).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, "tools")).mode & 0o777, 0o700);
  assert.ok(statSync(server.socketPath).isSocket());
});

test("each start has its own token, and the token is never in a response", async (t) => {
  const root = tempRoot(t);
  const first = await startToolServer({
    dataRoot: root,
    sessionId: "s1",
    tools: [echo()],
  });
  const second = await startToolServer({
    dataRoot: root,
    sessionId: "s2",
    tools: [echo()],
  });
  t.after(() => Promise.all([first.close(), second.close()]));
  assert.notEqual(auth(first), auth(second));
  const refused = await callToolSocket(first.socketPath, {
    token: auth(second),
    list: true,
  });
  assert.equal(refused.ok, false);
  assert.ok(!JSON.stringify(refused).includes(auth(second)));
});

test("a wrong or missing token is refused and the tool is not run", async (t) => {
  const calls: unknown[] = [];
  const server = await serve(t, tempRoot(t), [echo(calls)]);
  const wrong = await callToolSocket(server.socketPath, {
    token: "0".repeat(64),
    tool: "echo",
    args: {},
  });
  assert.ok(!wrong.ok && wrong.code === "auth");
  assert.match(!wrong.ok ? wrong.message : "", /Action: /);
  const empty = await callToolSocket(server.socketPath, {
    token: "",
    tool: "echo",
    args: {},
  });
  assert.ok(!empty.ok && empty.code === "auth");
  const noToken = parseResponse(
    (await raw(server.socketPath, '{"tool":"echo","args":{}}\n')).trim(),
  );
  assert.ok(noToken !== undefined && !noToken.ok && noToken.code === "auth");
  const listing = await callToolSocket(server.socketPath, {
    token: "x",
    list: true,
  });
  assert.ok(!listing.ok && listing.code === "auth");
  assert.deepEqual(calls, []);
});

test("a malformed request with the right token is bad_request; without it, auth first", async (t) => {
  const server = await serve(t, tempRoot(t));
  const token = auth(server);
  const reply = async (line: string): Promise<ToolResponse> =>
    parseResponse((await raw(server.socketPath, `${line}\n`)).trim())!;
  for (const line of [
    `{"token":"${token}","tool":"echo","args":[1]}`,
    `{"token":"${token}"}`,
    `{"token":"${token}","tool":7}`,
  ]) {
    const r = await reply(line);
    assert.ok(!r.ok && r.code === "bad_request", line);
    assert.match(!r.ok ? r.message : "", /Action: /);
  }
  const notJson = await reply("not json");
  assert.ok(!notJson.ok && notJson.code === "auth");
  const notAuth = await reply('{"token":"bad","tool":7}');
  assert.ok(!notAuth.ok && notAuth.code === "auth");
});

test("an oversize request is refused without being run", async (t) => {
  const calls: unknown[] = [];
  const server = await serve(t, tempRoot(t), [echo(calls)]);
  const big = JSON.stringify({
    token: auth(server),
    tool: "echo",
    args: { x: "y".repeat(MAX_REQUEST_BYTES) },
  });
  const unfinished = parseResponse((await raw(server.socketPath, big)).trim());
  assert.ok(unfinished !== undefined && !unfinished.ok && unfinished.code === "too_large");
  const finished = parseResponse((await raw(server.socketPath, `${big}\n`)).trim());
  assert.ok(finished !== undefined && !finished.ok && finished.code === "too_large");
  assert.match(!finished!.ok ? finished!.message : "", /Action: /);
  assert.deepEqual(calls, []);
});

test("a caller that never finishes its request line is dropped with a timeout reply", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const server = await serve(t, tempRoot(t));
  const pending = raw(server.socketPath, '{"token":');
  await new Promise((resolve) => setImmediate(resolve));
  mock.timers.tick(10_000);
  const response = parseResponse((await pending).trim());
  assert.ok(response !== undefined && !response.ok && response.code === "timeout");
});

test("an unknown tool names the available tools; no name lists them", async (t) => {
  const server = await serve(t, tempRoot(t), [echo(), { name: "other", call: echo().call }]);
  const response = await callToolSocket(server.socketPath, {
    token: auth(server),
    tool: "nope",
    args: {},
  });
  assert.ok(!response.ok && response.code === "unknown_tool");
  assert.match(!response.ok ? response.message : "", /Available tools: echo, other/);
  const list = await callToolSocket(server.socketPath, {
    token: auth(server),
    list: true,
  });
  assert.deepEqual(list, { ok: true, text: "echo\nother", isError: false });
});

test("a tool error is a result; a tool that throws is reported, not fatal", async (t) => {
  const server = await serve(t, tempRoot(t), [
    {
      name: "bad",
      call: async () => ({ text: "no such agent", isError: true }),
    },
    {
      name: "boom",
      call: async () => {
        throw new Error("exploded");
      },
    },
    echo(),
  ]);
  const token = auth(server);
  assert.deepEqual(await callToolSocket(server.socketPath, { token, tool: "bad", args: {} }), {
    ok: true,
    text: "no such agent",
    isError: true,
  });
  const boom = await callToolSocket(server.socketPath, {
    token,
    tool: "boom",
    args: {},
  });
  assert.ok(boom.ok && boom.isError);
  assert.match(boom.ok ? boom.text : "", /exploded.*Action: /s);
  assert.ok((await callToolSocket(server.socketPath, { token, tool: "echo", args: {} })).ok);
});

test("a server serves only its own session's tools", async (t) => {
  const root = tempRoot(t);
  const a = await serve(t, root, [{ name: "only_a", call: echo().call }], "session-a");
  const b = await serve(t, root, [{ name: "only_b", call: echo().call }], "session-b");
  assert.notEqual(a.socketPath, b.socketPath);
  const crossed = await callToolSocket(a.socketPath, {
    token: auth(b),
    tool: "only_b",
    args: {},
  });
  assert.ok(!crossed.ok && crossed.code === "auth");
  const own = await callToolSocket(b.socketPath, {
    token: auth(b),
    tool: "only_a",
    args: {},
  });
  assert.ok(!own.ok && own.code === "unknown_tool");
});

test("a stale socket file is replaced; a live server for the same session is refused", async (t) => {
  const root = tempRoot(t);
  const path = toolSocketPath(root, "session-a");
  mkdirSync(join(root, "tools"), { mode: 0o700 });
  // A process that listens and is killed leaves a socket file with no listener.
  try {
    execFileSync(process.execPath, [
      "-e",
      `require("net").createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, "SIGKILL"))`,
    ]);
  } catch {
    // killed on purpose
  }
  assert.ok(statSync(path).isSocket(), "the fixture left a stale socket");
  const first = await serve(t, root);
  assert.ok((await callToolSocket(first.socketPath, { token: auth(first), list: true })).ok);

  await assert.rejects(
    startToolServer({
      dataRoot: root,
      sessionId: "session-a",
      tools: [echo()],
    }),
    /already has a live tool server.*Action: stop the other owner/s,
  );
  // The refused start did not disturb the live server.
  assert.ok((await callToolSocket(first.socketPath, { token: auth(first), list: true })).ok);
});

test("close removes the socket, is idempotent, and later calls find nothing", async (t) => {
  const server = await startToolServer({
    dataRoot: tempRoot(t),
    sessionId: "s",
    tools: [echo()],
  });
  const request = { token: auth(server), list: true } as const;
  assert.ok((await callToolSocket(server.socketPath, request)).ok);
  await server.close();
  await server.close();
  assert.equal(existsSync(server.socketPath), false);
  await assert.rejects(
    callToolSocket(server.socketPath, request),
    (e: unknown) => e instanceof ToolTransportError && e.failure === "not_found",
  );
});

test("a close during a call drops the connection instead of leaving it open", async (t) => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const server = await startToolServer({
    dataRoot: tempRoot(t),
    sessionId: "s",
    tools: [
      {
        name: "slow",
        call: async () => (await gate, { text: "late", isError: false }),
      },
    ],
  });
  const call = callToolSocket(server.socketPath, {
    token: auth(server),
    tool: "slow",
    args: {},
  });
  await new Promise((resolve) => setTimeout(resolve, 50)); // let the request arrive
  await server.close();
  await assert.rejects(
    call,
    (e: unknown) => e instanceof ToolTransportError && e.failure === "closed",
  );
  release();
});

test("start refuses an unsafe directory with cause and action", async (t) => {
  // Group or other access.
  const loose = tempRoot(t);
  mkdirSync(join(loose, "tools"), { mode: 0o755 });
  chmodSync(join(loose, "tools"), 0o755);
  await assert.rejects(
    startToolServer({ dataRoot: loose, sessionId: "s", tools: [echo()] }),
    /accessible to group or others.*Action: run `chmod 700/s,
  );
  // A symlink in place of the directory.
  const linked = tempRoot(t);
  const elsewhere = tempRoot(t);
  symlinkSync(elsewhere, join(linked, "tools"));
  await assert.rejects(
    startToolServer({ dataRoot: linked, sessionId: "s", tools: [echo()] }),
    /not a plain directory.*Action: /s,
  );
  // A file in place of the directory.
  const file = tempRoot(t);
  writeFileSync(join(file, "tools"), "x");
  await assert.rejects(
    startToolServer({ dataRoot: file, sessionId: "s", tools: [echo()] }),
    /not a plain directory/,
  );
  // A data root that is itself a link is resolved, so the socket lives at the real location.
  const realRoot = tempRoot(t);
  const viaLink = join(tempRoot(t), "link");
  symlinkSync(realRoot, viaLink);
  const server = await serve(t, viaLink);
  assert.ok(server.socketPath.startsWith(`${statSync(realRoot).isDirectory() ? realRoot : ""}/`));
});

test("a path that is not a socket is never deleted", async (t) => {
  const root = tempRoot(t);
  const path = toolSocketPath(root, "s");
  mkdirSync(join(root, "tools"), { mode: 0o700 });
  writeFileSync(path, "precious");
  await assert.rejects(
    startToolServer({ dataRoot: root, sessionId: "s", tools: [echo()] }),
    /is not a socket, so it is left alone.*Action: /s,
  );
  assert.ok(existsSync(path));
});

test("a too-long socket path fails with the length and a shorter data root to use", async (t) => {
  const root = join(tempRoot(t), "d".repeat(100));
  mkdirSync(root);
  await assert.rejects(
    startToolServer({ dataRoot: root, sessionId: "s", tools: [echo()] }),
    /bytes, over the 103 a Unix socket allows.*Action: set PELEGATE_DATA_DIR to a shorter/s,
  );
});

test("start refuses an empty session id and a duplicate tool name", async (t) => {
  const root = tempRoot(t);
  await assert.rejects(
    startToolServer({ dataRoot: root, sessionId: "", tools: [echo()] }),
    /session id is empty.*Action: /s,
  );
  await assert.rejects(
    startToolServer({
      dataRoot: root,
      sessionId: "s",
      tools: [echo(), echo()],
    }),
    /listed twice.*Action: /s,
  );
});

test("the transport reports an owner that closes early, garbage, and a missing socket", async (t) => {
  const root = tempRoot(t);
  const { createServer } = await import("node:net");
  const closer = createServer((socket) => socket.end());
  const garbage = createServer((socket) => socket.end("not a response\n"));
  const closerPath = join(root, "c.sock");
  const garbagePath = join(root, "g.sock");
  await new Promise<void>((resolve) => closer.listen(closerPath, resolve));
  await new Promise<void>((resolve) => garbage.listen(garbagePath, resolve));
  t.after(() => {
    closer.close();
    garbage.close();
  });
  const expect = async (path: string, failure: string): Promise<void> =>
    assert.rejects(
      callToolSocket(path, { token: "t", list: true }),
      (e: unknown) => e instanceof ToolTransportError && e.failure === failure,
    );
  await expect(closerPath, "closed");
  await expect(garbagePath, "protocol");
  await expect(join(root, "missing.sock"), "not_found");
});
