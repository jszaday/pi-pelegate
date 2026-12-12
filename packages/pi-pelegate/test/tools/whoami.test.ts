import assert from "node:assert/strict";
import test from "node:test";
import type { ChildContract } from "@jszaday/pelegate/ports/runtime";
import {
  assertJsonRoundTrip,
  identity,
  makeToolContext,
  settingsWith,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import { whoami } from "@jszaday/pelegate/tools/whoami";

const contract = (patch: Partial<ChildContract> = {}): ChildContract => ({
  mailbox: "/data/mailboxes/abc",
  runId: "run-9",
  ownerSessionId: "sess-mid",
  label: "worker-2",
  definition: "scout",
  allowedDefinitions: [],
  ...patch,
});

test("whoami: no parameters, schema round-trips", () => {
  const t = registerOne(whoami);
  assert.deepEqual(t.properties(), []);
  assertJsonRoundTrip(t.schema);
  assert.equal(t.tool.name, "whoami");
});

test("whoami: a top-level session gets its peer id and how peers reach it", async () => {
  const ctx = makeToolContext({
    identity: identity({ sessionId: "sess-top", scopeId: "sess-top", sessionFile: "/s/top.jsonl" }),
  }).ctx;
  const run = await registerOne(whoami, { ctx }).run({});
  assert.equal(run.isError, false);
  assert.match(run.text, /top-level session \(depth 0\)/);
  assert.match(run.text, /Peer id: sess-top/);
  assert.match(run.text, /Terminal: t-owner/);
  assert.match(run.text, /pi session id: sess-top/);
  assert.match(run.text, /pi session file: \/s\/top\.jsonl/);
  assert.match(run.text, /Scope id: sess-top/);
  assert.match(run.text, /Peers message you with message_peer peer=sess-top\./);
  assert.equal(run.details.peerId, "sess-top");
  assert.equal(run.details.role, "top-level");
  assert.equal(run.details.depth, 0);
});

test("whoami: a depth-2 child gets label, run id, owner and how its owner addresses it", async () => {
  const ctx = makeToolContext({
    identity: identity({
      role: "child",
      depth: 2,
      sessionId: "sess-kid",
      scopeId: "sess-root",
      terminalId: "t-kid",
      child: contract(),
    }),
  }).ctx;
  const run = await registerOne(whoami, { ctx }).run({});
  assert.match(run.text, /child agent at depth 2/);
  assert.match(run.text, /Label: worker-2/);
  assert.match(run.text, /Run id: run-9/);
  assert.match(run.text, /Owner session: sess-mid/);
  assert.match(run.text, /Terminal: t-kid/);
  assert.match(run.text, /Scope id: sess-root/);
  assert.match(run.text, /Your owner addresses you as "worker-2"\./);
  assert.doesNotMatch(run.text, /Peer id/, "a child is not a peer");
  assert.equal(run.details.label, "worker-2");
  assert.equal(run.details.peerId, undefined);
  assert.equal(run.details.depth, 2);
});

test("whoami: no peer id outside hc or with peers off, and it says why", async () => {
  const outside = await registerOne(whoami, {
    ctx: makeToolContext({ identity: identity({ terminalId: undefined }) }).ctx,
  }).run({});
  assert.doesNotMatch(outside.text, /Peer id/);
  assert.match(outside.text, /Terminal: none/);
  assert.match(outside.text, /Peers cannot message you/);
  const off = await registerOne(whoami, {
    ctx: makeToolContext({ settings: settingsWith((s) => (s.peers.enabled = false)) }).ctx,
  }).run({});
  assert.doesNotMatch(off.text, /Peer id/);
});
