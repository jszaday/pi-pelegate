// Scenario 4: the owner restarts while a child works. Records written while it is down are
// delivered once by the new instances, and what was delivered before is not delivered again.

import assert from "node:assert/strict";
import test from "node:test";
import { expectOk, lifecycleWorld } from "../support/lifecycle-world.ts";

test("owner restart: recovery reattaches, every record is delivered exactly once", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  const long = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "long job" })),
  );
  const second = expectOk(
    await world.drive(
      world.owner.delegation.delegate({ definition: "scout", task: "other job", label: "other" }),
    ),
  );
  // Close on result stops a settled child; a child that never reports idle keeps its terminal for
  // the whole grace, so it is still live when the new owner recovers.
  world.w.hc.setProgram(long.terminalId, "stuck");
  world.w.hc.setProgram(second.terminalId, "stuck");
  const child = world.child("scout");
  const other = world.child("other");
  await child.startup;
  await other.startup;
  expectOk(await child.runtime.notifyOwner({ text: "before the restart" }));
  await world.flush();
  assert.equal(world.seen().length, 1);

  const oldOwner = world.owner;
  await world.stopOwner(oldOwner);
  // The owner is down: the child asks, then settles with a result.
  expectOk(await child.runtime.awaitOwner({ text: "while you were away?" }));
  await other.finish("work done");
  await world.flush(6);
  assert.equal(world.seen().length, 1, "a stopped owner delivers nothing");

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  const report = await fresh.recovery.recover();
  assert.deepEqual(report.reattached.sort(), ["other", "scout"]);
  await world.flush(6);
  const kinds = world.seen().map((n) => n.kind);
  assert.equal(kinds[0], "ownerMessage");
  assert.deepEqual(kinds.slice(1).sort(), ["ask", "result"], JSON.stringify(kinds));
  assert.match(world.seenOf("result")[0]!.content, /result:other#1/);
  await world.flush(10);
  assert.equal(world.seen().length, 3, "no record is delivered twice");
  assert.deepEqual(world.w.logger.at("error"), []);
  // The old instances stay silent even when the mailbox changes again.
  expectOk(await child.runtime.notifyOwner({ text: "after the restart" }));
  await world.flush();
  assert.equal(world.seen().length, 4);
  assert.match(world.seen()[3]!.content, /after the restart/);
});
