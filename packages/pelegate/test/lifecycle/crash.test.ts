// Scenario 5: a child crashes; the owner gets one synthetic `exited` result; resume_agent reuses
// the mailbox and the next result is #2.

import assert from "node:assert/strict";
import test from "node:test";
import { expectOk, lifecycleWorld } from "../support/lifecycle-world.ts";

test("child crash: one synthetic exited result, then resume delivers result #2", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  const first = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "risky" })),
  );
  const crashed = world.child("scout");
  await crashed.startup;
  await world.flush();
  world.w.hc.exit(first.terminalId, { exit_code: 139, reason: "exited" });
  await world.flush(6);
  const notices = world.seen();
  assert.equal(notices.length, 1, JSON.stringify(notices.map((n) => n.content)));
  assert.equal(notices[0]!.details?.outcome, "exited");
  assert.match(notices[0]!.content, /result:scout#1/);
  await world.flush(10);
  assert.equal(world.seen().length, 1, "exactly one synthetic result");
  assert.equal(world.w.store.list(crashed.mailbox, ["result"]).length, 1);

  const resumed = expectOk(
    await world.drive(
      world.owner.delegation.resume({ session: "result:scout#1", task: "try again" }),
    ),
  );
  assert.equal(resumed.label, "scout", "the mailbox is reused");
  assert.equal(resumed.sessionId, first.sessionId);
  const second = world.child("scout");
  assert.notEqual(second, crashed);
  assert.equal((await second.startup).status, "ready");
  assert.match(second.session.injections[0]!.text, /try again/);
  await second.finish("recovered");
  await world.flush(6);
  const results = world.seenOf("result");
  assert.equal(results.length, 2, JSON.stringify(world.seen().map((n) => n.content)));
  assert.match(results[1]!.content, /result:scout#2/);
  assert.match(results[1]!.content, /recovered/);
  await world.flush(10);
  assert.equal(world.seen().length, 2);
  const state = world.w.store.readState(crashed.mailbox)!;
  assert.equal(state.lifecycle, "settled");
  assert.equal(world.w.store.list(crashed.mailbox, ["result"]).length, 2);
  assert.deepEqual(world.w.logger.at("error"), []);
});
