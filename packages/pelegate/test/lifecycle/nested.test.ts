// Scenario 3: a child delegates a grandchild (depth 2 of maxAgentDepth 4); stop on the child stops
// the grandchild first; both terminals are removed and the session files are kept.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { expectOk, lifecycleWorld } from "../support/lifecycle-world.ts";

test("stop on the child reaps it, then its grandchild; terminals go, session files stay", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  assert.equal(world.settings.delegation.maxAgentDepth, 4);
  const lead = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "lead", task: "coordinate" })),
  );
  const leadProc = world.child("lead");
  assert.equal((await leadProc.startup).status, "ready");
  assert.equal(leadProc.identity.depth, 1);
  // The child delegates with its own service, from its own identity.
  const grand = expectOk(
    await world.drive(leadProc.delegation.delegate({ definition: "scout", task: "dig" })),
  );
  const grandProc = world.child(grand.label);
  assert.equal((await grandProc.startup).status, "ready");
  assert.equal(grandProc.identity.depth, 2);
  assert.equal(grandProc.identity.child!.ownerSessionId, leadProc.identity.sessionId);
  await world.flush();

  const stopped = expectOk(await world.drive(world.owner.delegation.stop("lead")));
  assert.deepEqual(stopped.stopped, ["lead", grand.label]);
  assert.deepEqual(stopped.removed.sort(), [lead.terminalId, grand.terminalId].sort());
  const kills = world.w.hc.callsTo("terminal.kill").map((c) => c.params.terminal);
  assert.deepEqual(
    kills,
    [lead.terminalId, grand.terminalId],
    "top-down: the child is killed first",
  );
  assert.deepEqual(await world.knownTerminals(), [], "both terminals are gone from hc");
  for (const sessionId of [lead.sessionId, grand.sessionId]) {
    const info = await world.sessions.locate({ sessionId });
    assert.ok(info && existsSync(info.path), `session file of ${sessionId} is kept`);
  }
  assert.equal(world.w.store.readState(leadProc.mailbox)!.lifecycle, "exited");
  assert.equal(world.w.store.readState(grandProc.mailbox)!.lifecycle, "exited");
  await world.flush(6);
  assert.equal(world.w.store.readState(leadProc.mailbox)!.activeRequestId, undefined, "closed");
  // The killed child had an unanswered request, so the owner is told once (outcome exited);
  // the grandchild's owner is the dead child, so nobody is told about it.
  await world.flush(6);
  const notices = world.seen();
  assert.equal(notices.length, 1, JSON.stringify(notices.map((n) => n.content)));
  assert.equal(notices[0]!.details?.outcome, "exited");
  assert.equal(notices[0]!.from, "lead");
  assert.deepEqual(world.w.logger.at("error"), []);
});
