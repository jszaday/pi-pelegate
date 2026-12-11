// Scenario 8: hc restarts under a new core id. The owner settles, kills and removes nothing, raises
// one alert, and the still-running child's later result is delivered once.

import assert from "node:assert/strict";
import test from "node:test";
import { expectFailure, expectOk, lifecycleWorld } from "../support/lifecycle-world.ts";

test("hc core restart: nothing settled, killed or removed; one alert; stop refuses", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "job" })),
  );
  const child = world.child("scout");
  await child.startup;
  await world.flush();
  const before = world.w.store.readState(child.mailbox)!;

  world.w.hc.restartCore("core-2");
  await world.flush(8);
  await world.owner.status.refresh();
  await world.flush(8);

  // The child's own liveness pulse may touch timestamps; the owner must not change anything else.
  const after = world.w.store.readState(child.mailbox)!;
  for (const key of ["lifecycle", "coreId", "terminalId", "activeRequestId"] as const)
    assert.equal(after[key], before[key], key);
  assert.equal(world.w.store.list(child.mailbox, ["result"]).length, 0, "nothing settled");
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
  assert.equal(world.w.hc.callsTo("terminal.rm").length, 0);
  assert.equal(world.w.notifier.alerts.length, 1, JSON.stringify(world.w.notifier.alerts));
  assert.match(world.w.notifier.alerts[0]!.text, /core-1/);
  assert.match(world.w.notifier.alerts[0]!.text, /core-2/);
  assert.equal(world.owner.status.status("scout")?.liveness, "unknown");

  // stop must not treat "no terminal under this core" as death.
  const refused = expectFailure(
    await world.drive(world.owner.delegation.stop("scout")),
    "hc_unavailable",
  );
  assert.match(refused.action, /original core/);
  assert.equal(world.w.store.readState(child.mailbox)!.lifecycle, before.lifecycle);

  // The child never noticed; its result is delivered once, with no synthetic duplicate.
  await child.finish("still alive");
  await world.flush(8);
  const notices = world.seen();
  assert.equal(notices.length, 1, JSON.stringify(notices.map((n) => n.content)));
  assert.equal(notices[0]!.details?.outcome, "completed");
  assert.equal(world.w.store.list(child.mailbox, ["result"]).length, 1);
  assert.equal(world.w.store.readState(child.mailbox)!.lifecycle, "settled");
});
