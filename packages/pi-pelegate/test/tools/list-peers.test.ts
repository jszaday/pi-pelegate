import assert from "node:assert/strict";
import test from "node:test";
import {
  assertJsonRoundTrip,
  gateInput,
  identity,
  makeToolContext,
  ownerScope,
  serviceError,
  settingsWith,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import { listPeers, PEER_GUIDANCE } from "@jszaday/pelegate/tools/list-peers";

test("list_peers: empty schema that round-trips; guidance ported without herdsman roles", () => {
  const t = registerOne(listPeers);
  assert.deepEqual(t.properties(), []);
  assertJsonRoundTrip(t.schema);
  assert.equal(t.tool.name, "list_peers");
  assert.deepEqual(t.tool.promptGuidelines, [PEER_GUIDANCE]);
  assert.doesNotMatch(
    JSON.stringify([t.tool.description, t.tool.promptGuidelines]),
    /herdsman|pane|workspace|supervisor|coordinator|worktree|manager|chief|project|lead\b/i,
  );
});

test("list_peers: visible by default, hidden when peers.enabled is false or in a child", () => {
  assert.ok(registerOne(listPeers).pi.active.includes("list_peers"));
  const off = registerOne(listPeers, {
    gate: gateInput(settingsWith((s) => (s.peers.enabled = false))),
  });
  assert.equal(off.pi.active.includes("list_peers"), false);
  const child = registerOne(listPeers, {
    gate: gateInput(undefined, ownerScope({ isChild: true, depth: 1 })),
  });
  assert.equal(child.pi.active.includes("list_peers"), false);
});

test("list_peers: lists each peer with session id, name, cwd and terminal", async () => {
  const h = makeToolContext();
  h.stubs.peers.setResult("list", {
    ok: true,
    value: {
      peers: [{ sessionId: "s-2", name: "api work", cwd: "/work/api", terminalId: "t-2" }],
      disconnected: [],
    },
  });
  const run = await registerOne(listPeers, { ctx: h.ctx }).run({});
  assert.equal(run.isError, false);
  assert.match(run.text, /Peer sessions \(1\):/);
  assert.match(run.text, /- "api work": session s-2, cwd \/work\/api, terminal t-2/);
  assert.deepEqual(run.details.peers, [
    { sessionId: "s-2", name: "api work", cwd: "/work/api", terminalId: "t-2" },
  ]);
});

test("list_peers: names a peer's machine and the machines that are not connected (#378)", async () => {
  const h = makeToolContext();
  const remote = {
    sessionId: "s-3",
    name: "far",
    cwd: "/w",
    terminalId: "laptop/t3",
    machine: "laptop",
  };
  h.stubs.peers.setResult("list", {
    ok: true,
    value: { peers: [remote], disconnected: [{ name: "server", state: "unreachable" }] },
  });
  const run = await registerOne(listPeers, { ctx: h.ctx }).run({});
  assert.match(run.text, /terminal laptop\/t3, on machine "laptop" \(cannot be messaged\)/);
  assert.match(
    run.text,
    /Machines not connected, so their peers are not listed: "server" \(unreachable\)\./,
  );
  assert.deepEqual(run.details.peers, [remote]);
  assert.deepEqual(run.details.disconnected, [{ name: "server", state: "unreachable" }]);
});

test("list_peers: an empty listing says so without claiming no sessions exist", async () => {
  const run = await registerOne(listPeers).run({});
  assert.match(run.text, /No other peer sessions are running/);
  assert.match(run.text, /Only pi sessions with pelegate inside hc are listed/);
  assert.doesNotMatch(run.text, /machine/i);
});

test("list_peers: peers_unavailable is formatted with cause, action and code", async () => {
  const h = makeToolContext();
  h.stubs.peers.fail(
    "list",
    serviceError({
      code: "peers_unavailable",
      message: "This session is not running inside a herdr-core terminal.",
      action: "Ask the user to start pi inside an hc terminal.",
    }),
  );
  const run = await registerOne(listPeers, { ctx: h.ctx }).run({});
  assert.equal(run.isError, true);
  assert.match(run.text, /not running inside a herdr-core terminal/);
  assert.match(run.text, /Action: Ask the user/);
  assert.match(run.text, /\(code: peers_unavailable\)/);
});

test("list_peers: the tool's AbortSignal reaches the service", async () => {
  const h = makeToolContext();
  const controller = new AbortController();
  await registerOne(listPeers, { ctx: h.ctx }).run({}, controller.signal);
  assert.equal(h.stubs.peers.callsOf("list")[0]![0], controller.signal);
});

test("list_peers: states the caller's own peer id and marks an entry that is the caller", async () => {
  const h = makeToolContext({ identity: identity({ sessionId: "s-me" }) });
  h.stubs.peers.setResult("list", {
    ok: true,
    value: {
      peers: [
        { sessionId: "s-me", name: "me", cwd: "/w/me", terminalId: "t-me" },
        { sessionId: "s-2", name: "api", cwd: "/w/api", terminalId: "t-2" },
      ],
      disconnected: [],
    },
  });
  const run = await registerOne(listPeers, { ctx: h.ctx }).run({});
  assert.match(run.text, /^You are peer s-me; others message you with this id\./);
  assert.match(run.text, /session s-me \(you\), cwd/);
  assert.doesNotMatch(run.text, /session s-2 \(you\)/);
});
