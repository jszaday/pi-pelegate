import assert from "node:assert/strict";
import test from "node:test";
import { createMcpServer, serveLines, SUPPORTED_PROTOCOL_VERSIONS, type McpTool } from "./mcp.ts";

const echo: McpTool = {
  name: "echo",
  description: "Echo the text.",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
  async call(args) {
    return args.text === "boom"
      ? { text: "boom failed\nAction: do not say boom.", isError: true }
      : { text: String(args.text ?? ""), isError: false };
  },
};

function make() {
  const logs: string[] = [];
  const server = createMcpServer({
    tools: [echo],
    info: { name: "pelegate", version: "9.9.9" },
    log: (m) => logs.push(m),
  });
  const rpc = async (frame: unknown) => {
    const out = await server.handle(typeof frame === "string" ? frame : JSON.stringify(frame));
    return out === undefined ? undefined : JSON.parse(out);
  };
  return { server, rpc, logs };
}

test("initialize echoes a supported protocol version and declares tools", async () => {
  const { rpc } = make();
  const r = await rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c" } },
  });
  assert.equal(r.id, 1);
  assert.equal(r.result.protocolVersion, "2025-06-18");
  assert.deepEqual(r.result.capabilities, { tools: {} });
  assert.deepEqual(r.result.serverInfo, { name: "pelegate", version: "9.9.9" });
});

test("initialize answers an unknown version with the newest supported one", async () => {
  const { rpc } = make();
  const r = await rpc({
    jsonrpc: "2.0",
    id: "a",
    method: "initialize",
    params: { protocolVersion: "1999-01-01" },
  });
  assert.equal(r.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
  // negative control: a supported version is not rewritten
  const same = await rpc({
    jsonrpc: "2.0",
    id: "b",
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  assert.equal(same.result.protocolVersion, "2024-11-05");
});

test("notifications get no response; ping answers {}", async () => {
  const { rpc, logs } = make();
  assert.equal(await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
  assert.equal(await rpc({ jsonrpc: "2.0", method: "notifications/whatever" }), undefined);
  assert.equal(logs.length, 1);
  assert.deepEqual((await rpc({ jsonrpc: "2.0", id: 7, method: "ping" })).result, {});
});

test("tools/list lists name, description and a JSON schema", async () => {
  const { rpc } = make();
  const r = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(r.result.tools, [
    { name: "echo", description: "Echo the text.", inputSchema: echo.inputSchema },
  ]);
});

test("tools/call returns text content; a tool failure is isError, not a JSON-RPC error", async () => {
  const { rpc } = make();
  const ok = await rpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "echo", arguments: { text: "hi" } },
  });
  assert.deepEqual(ok.result, { content: [{ type: "text", text: "hi" }], isError: false });
  const bad = await rpc({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "echo", arguments: { text: "boom" } },
  });
  assert.equal(bad.error, undefined);
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /Action:/);
});

test("tools/call with a missing arguments field passes {}", async () => {
  const { rpc } = make();
  const r = await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "echo" } });
  assert.equal(r.result.isError, false);
});

test("tools/call with an unknown tool or bad params is -32602 with an action", async () => {
  const { rpc } = make();
  for (const params of [
    { name: "nope" },
    {},
    { name: "echo", arguments: [1] },
    { name: "echo", arguments: null },
  ]) {
    const r = await rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params });
    assert.equal(r.error.code, -32602);
    assert.match(r.error.message, /Action:/);
  }
});

test("a frame without jsonrpc 2.0 is -32600, not served", async () => {
  const { rpc } = make();
  for (const frame of [
    { jsonrpc: "1.0", id: 1, method: "ping" },
    { id: 1, method: "ping" },
    { jsonrpc: 2, id: 1, method: "ping" },
  ]) {
    const r = await rpc(frame);
    assert.equal(r.error.code, -32600, JSON.stringify(frame));
    assert.equal(r.id, null);
  }
});

test("an unknown method is -32601", async () => {
  const { rpc } = make();
  const r = await rpc({ jsonrpc: "2.0", id: 8, method: "resources/list" });
  assert.equal(r.id, 8);
  assert.equal(r.error.code, -32601);
  assert.match(r.error.message, /Action:/);
});

test("malformed frames: bad JSON is -32700, a non-request is -32600, both with id null", async () => {
  const { rpc } = make();
  const parse = await rpc("{not json");
  assert.equal(parse.error.code, -32700);
  assert.equal(parse.id, null);
  for (const frame of [[], 5, { id: 1 }, { jsonrpc: "2.0", id: {}, method: "ping" }]) {
    const r = await rpc(frame);
    assert.equal(r.error.code, -32600, JSON.stringify(frame));
    assert.equal(r.id, null);
  }
});

test("a throwing tool surfaces as -32603 and does not stop the server", async () => {
  const logs: string[] = [];
  const server = createMcpServer({
    tools: [
      {
        ...echo,
        name: "throws",
        call: async () => {
          throw new Error("kaput");
        },
      },
    ],
    info: { name: "x", version: "1" },
    log: (m) => logs.push(m),
  });
  const r = JSON.parse(
    (await server.handle(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "throws" } }),
    ))!,
  );
  assert.equal(r.error.code, -32603);
  assert.match(r.error.message, /kaput/);
  assert.equal(logs.length, 1);
  const ping = await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }));
  assert.ok(ping);
});

test("serveLines frames one response per line, skips blanks and notifications, survives garbage", async () => {
  const { server } = make();
  const out: string[] = [];
  async function* input() {
    yield JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    yield "";
    yield "garbage";
    yield JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    yield JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
  }
  await serveLines(server, input(), (f) => out.push(f));
  assert.equal(out.length, 3);
  for (const f of out) assert.equal(f.includes("\n"), false);
  const parsed = out.map((f) => JSON.parse(f));
  assert.deepEqual(parsed.map((p) => p.id).sort(), [1, 2, null]);
});

test("serveLines answers a call still running when the input ends", async () => {
  let finish!: () => void;
  const running = new Promise<void>((resolve) => (finish = resolve));
  const slow: McpTool = {
    ...echo,
    call: async () => (await running, { text: "done", isError: false }),
  };
  const server = createMcpServer({
    tools: [slow],
    info: { name: "pelegate", version: "9.9.9" },
    log: () => undefined,
  });
  const out: string[] = [];
  async function* input() {
    yield JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo" } });
    setImmediate(finish);
  }
  await serveLines(server, input(), (f) => out.push(f));
  assert.equal(out.length, 1);
  assert.match(out[0]!, /done/);
});

test("serveLines logs a failed write with cause and action, stops serving and resolves", async () => {
  const { server } = make();
  const written: string[] = [];
  const logs: string[] = [];
  let reads = 0;
  async function* input() {
    reads++;
    yield JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    reads++;
    await new Promise(() => {}); // the client is gone: stdin would never end on its own
  }
  await serveLines(
    server,
    input(),
    () => {
      throw new Error("write EPIPE");
    },
    (m) => logs.push(m),
  );
  assert.deepEqual(written, []);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /write EPIPE.*Action: /);
  assert.equal(reads, 2);
});
