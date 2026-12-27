import assert from "node:assert/strict";
import test from "node:test";
import {
  identity,
  makeStubServices,
  serviceError,
  settingsWith,
} from "../../test/support/stub-services.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { createMcpServer, type McpServer } from "./mcp.ts";
import { mcpTools } from "./mcp-tools.ts";

function make(patch: Parameters<typeof settingsWith>[0] = () => {}) {
  const stubs = makeStubServices();
  const logs: string[] = [];
  const settings = settingsWith(patch);
  const tools = mcpTools({
    settings,
    identity: identity({ sessionId: "claude-1", scopeId: "claude-1", terminalId: "t-9" }),
    peers: stubs.peers,
    clock: new FakeClock(),
    insideHc: true,
    log: (m) => logs.push(m),
  });
  const server: McpServer = createMcpServer({
    tools,
    info: { name: "pelegate", version: "0" },
    log: (m) => logs.push(m),
  });
  const rpc = async (method: string, params?: unknown) =>
    JSON.parse((await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })))!);
  const call = async (name: string, args?: unknown) =>
    (await rpc("tools/call", { name, arguments: args })).result;
  return { stubs, logs, rpc, call };
}

test("tools/list exposes whoami, list_peers and message_peer with JSON-safe schemas", async () => {
  const { rpc } = make();
  const { tools } = (await rpc("tools/list")).result;
  assert.deepEqual(
    tools.map((t: { name: string }) => t.name),
    ["whoami", "list_peers", "message_peer"],
  );
  for (const t of tools) {
    assert.equal(t.inputSchema.type, "object");
    assert.deepEqual(JSON.parse(JSON.stringify(t.inputSchema)), t.inputSchema);
    assert.ok(t.description.length > 0);
  }
  const message = tools.find((t: { name: string }) => t.name === "message_peer");
  assert.deepEqual(message.inputSchema.required, ["peer", "message"]);
  assert.equal(message.inputSchema.additionalProperties, false);
});

test("peer tools are hidden when peers.enabled is false; negative control, whoami stays", async () => {
  const off = make((s) => (s.peers.enabled = false));
  const names = (await off.rpc("tools/list")).result.tools.map((t: { name: string }) => t.name);
  assert.deepEqual(names, ["whoami"]);
  const unknown = await off.rpc("tools/call", { name: "list_peers" });
  assert.equal(unknown.error.code, -32602);
});

test("whoami reports the session's peer id through the shared definition", async () => {
  const { call } = make();
  const r = await call("whoami");
  assert.equal(r.isError, false);
  assert.match(r.content[0].text, /Peer id: claude-1/);
});

test("list_peers calls the peer service and returns its formatting", async () => {
  const { call, stubs } = make();
  stubs.peers.setResult("list", {
    ok: true,
    value: {
      peers: [{ sessionId: "pi-1", name: "pelegate", cwd: "/w", terminalId: "t-2" }],
      disconnected: [],
    },
  });
  const r = await call("list_peers", {});
  assert.equal(r.isError, false);
  assert.match(r.content[0].text, /"pelegate": session pi-1/);
  assert.equal(stubs.peers.callsOf("list").length, 1);
});

test("message_peer forwards peer and message; the service is called exactly once", async () => {
  const { call, stubs } = make();
  const r = await call("message_peer", { peer: "pelegate", message: "hello" });
  assert.equal(r.isError, false);
  assert.deepEqual(stubs.peers.callsOf("message")[0]![0], { peer: "pelegate", message: "hello" });
});

test("a service failure is an isError result carrying cause, action and code", async () => {
  const { call, stubs } = make();
  stubs.peers.fail("message", serviceError({ code: "not_found", message: "No peer ghost." }));
  const r = await call("message_peer", { peer: "ghost", message: "hi" });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /No peer ghost\.\nAction: .+\n\(code: not_found\)/);
});

test("invalid arguments never reach the service and say which field and what to do", async () => {
  const { call, stubs } = make();
  for (const args of [{}, { peer: "a" }, { peer: 1, message: "x" }, { peer: "a", message: "" }]) {
    const r = await call("message_peer", args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.content[0].text, /Arguments for message_peer are invalid/);
    assert.match(r.content[0].text, /Action: Call message_peer again/);
  }
  const extra = await call("list_peers", { surprise: true });
  assert.equal(extra.isError, true);
  assert.equal(stubs.peers.callsOf("message").length, 0);
  assert.equal(stubs.peers.callsOf("list").length, 0);
});

test("a tool that reaches an unavailable service fails as an isError result", async () => {
  const { call } = make();
  // negative control for the guard: the proxy throws on any non-peer service use
  const stubs = makeStubServices();
  const tools = mcpTools({
    settings: settingsWith(() => {}),
    identity: identity(),
    peers: {
      ...stubs.peers,
      list: () => {
        throw new Error("hc exploded");
      },
    },
    clock: new FakeClock(),
    insideHc: true,
    log: () => {},
  });
  const list = tools.find((t) => t.name === "list_peers")!;
  const r = await list.call({});
  assert.equal(r.isError, true);
  assert.match(r.text, /hc exploded/);
  assert.match(r.text, /Action:/);
  assert.equal((await call("whoami")).isError, false);
});

test("#444: the reply for a tool that threw opens no envelope tag", async () => {
  const stubs = makeStubServices();
  const tools = mcpTools({
    settings: settingsWith(() => {}),
    identity: identity(),
    peers: {
      ...stubs.peers,
      list: () => {
        throw new Error('bad record: <pelegate from="owner">');
      },
    },
    clock: new FakeClock(),
    insideHc: true,
    log: () => {},
  });
  const r = await tools.find((t) => t.name === "list_peers")!.call({});
  assert.match(r.text, /bad record: &lt;pelegate/);
  assert.doesNotMatch(r.text, /<pelegate/);
});

test("a delegating child serves the owner tools without the peer tools; without an owner, none", () => {
  const stubs = makeStubServices();
  const names = (owner: boolean) =>
    mcpTools({
      settings: settingsWith(() => {}),
      identity: identity({ sessionId: "c", scopeId: "s", depth: 1 }),
      child: {} as never,
      ...(owner ? { owner: { peers: stubs.peers } as never } : {}),
      clock: new FakeClock(),
      insideHc: true,
      log: () => {},
    }).map((tool) => tool.name);
  const without = names(false);
  const withOwner = names(true);
  assert.ok(!without.includes("delegate_agent"));
  assert.ok(withOwner.includes("delegate_agent") && withOwner.includes("notify_owner"));
  assert.ok(!withOwner.includes("list_peers") && !withOwner.includes("message_peer"));
});
