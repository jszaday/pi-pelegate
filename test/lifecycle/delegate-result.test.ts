// Scenario 1: delegate -> child ready -> settle -> the owner is told once; list_agents and the
// widget snapshot agree with the mailbox.

import assert from "node:assert/strict";
import test from "node:test";
import { expectOk, lifecycleWorld } from "../support/lifecycle-world.ts";

test("delegate, child ready, settle: the owner gets result:<label>#1 exactly once", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  const delegated = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "find it" })),
  );
  assert.equal(delegated.label, "scout");
  const child = world.child("scout");
  assert.equal((await child.startup).status, "ready");
  assert.match(child.session.injections[0]!.text, /find it/);
  await child.finish("it is in src/");
  await world.flush();
  const notices = world.seen();
  assert.equal(notices.length, 1, JSON.stringify(notices.map((n) => n.content)));
  assert.equal(notices[0]!.kind, "result");
  assert.match(notices[0]!.content, /result:scout#1/);
  assert.match(notices[0]!.content, /it is in src\//);
  // Nothing more arrives however long the owner keeps watching.
  await world.flush(6);
  assert.equal(world.seen().length, 1);
  // list_agents, the widget snapshot and the mailbox agree.
  const listing = expectOk(await world.owner.inspection.listAgents());
  assert.equal(listing.agents.length, 1);
  assert.equal(listing.agents[0]!.lifecycle, "settled");
  assert.equal(listing.agents[0]!.liveness, "live");
  const rows = world.owner.status.snapshot().agents;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.label, "scout");
  assert.equal(rows[0]!.activeRequestId, undefined);
  const state = world.w.store.readState(child.mailbox)!;
  assert.equal(state.lifecycle, "settled");
  assert.equal(state.completedRequestId, delegated.requestId);
  assert.equal(world.w.store.list(child.mailbox, ["result"]).length, 1);
  assert.deepEqual(world.w.logger.at("error"), []);
});
