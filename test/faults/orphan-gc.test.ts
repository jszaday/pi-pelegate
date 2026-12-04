// Faults stream: orphan reclaim after an owner crash. Another owner session's garbage collection
// (`RecoveryService.collectGarbage`, amendments A9/R13) stops a child only when its owner is really
// gone, and cleaning up must not drop a result the owner never received. Sources: pi-herdsman
// lifecycle.md (orphaned children), FM-18/27 (stop only what is provably idle and unowned),
// TODO(orphan-owner-proof), amendments R13.

import assert from "node:assert/strict";
import test from "node:test";
import { settingsWith } from "../support/store-fixtures.ts";
import { expectOk, lifecycleWorld, type LifecycleWorld } from "../support/lifecycle-world.ts";
import { crashSide } from "./support/crash-owner.ts";
import { entryOf, mailboxes, otherOwnerRecovery, recordsOf } from "./support/crash2-world.ts";

const OWNER_TERMINAL = "t1";

function orphanWorld(t: Parameters<typeof lifecycleWorld>[0]): LifecycleWorld {
  return lifecycleWorld(t, {
    settings: settingsWith({
      mailbox: { noticeCoalesceMs: 0, retentionMs: 3600000 },
      // Close on result would close the idle finished children by itself: these tests are about
      // the orphan sweep, so the children stay open until it reclaims them.
      delegation: { orphanTtlMs: 600000, closeOnResult: false },
    }),
  });
}

/** Owner A starts one child, which answers and sits idle; then A's process crashes. */
async function idleChildOfCrashedOwner(world: LifecycleWorld) {
  await world.startOwner();
  expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "job" })),
  );
  const child = world.child("scout");
  await child.startup;
  await child.finish("answered");
  await world.flush();
  assert.equal(world.seenOf("result").length, 1, "the owner got the answer before it crashed");
  await crashSide(world.owner);
  return child;
}

const pastTtl = (world: LifecycleWorld, extra = 1) =>
  world.w.clock.advance(world.settings.delegation.orphanTtlMs + extra);

test("orphan gc: past the TTL but the launching terminal is still live (slow or restarting owner), the child is left running", async (t) => {
  const world = orphanWorld(t);
  await idleChildOfCrashedOwner(world);
  const other = otherOwnerRecovery(world);
  pastTtl(world);
  const report = await world.drive(other.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, [], JSON.stringify(report.issues));
  assert.equal((await world.liveTerminals()).length, 1, "still running");
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
  assert.notEqual(entryOf(world, "scout")!.state.lifecycle, "exited");
});

test("orphan gc: once the owner's terminal is gone for good and the TTL passed, the child is stopped and settled once", async (t) => {
  const world = orphanWorld(t);
  await idleChildOfCrashedOwner(world);
  const other = otherOwnerRecovery(world);
  world.w.hc.exit(OWNER_TERMINAL);
  pastTtl(world);
  const report = await world.drive(other.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, ["scout"], JSON.stringify(report.issues));
  assert.deepEqual(await world.liveTerminals(), [], "no leaked terminal");
  // The child had answered, so a stop leaves it settled (done); only unfinished work is exited.
  assert.equal(entryOf(world, "scout")!.state.lifecycle, "settled");
  assert.equal(recordsOf(world, "scout", "result").length, 1, "no synthetic result added");
  // Idempotent: a second sweep neither re-stops nor re-settles it.
  const kills = world.w.hc.callsTo("terminal.kill").length;
  const again = await world.drive(other.collectGarbage());
  assert.deepEqual(again.reclaimedOrphans, []);
  assert.equal(world.w.hc.callsTo("terminal.kill").length, kills);
});

test("orphan gc negative control: the owner is gone but the TTL has not passed, nothing is stopped", async (t) => {
  const world = orphanWorld(t);
  await idleChildOfCrashedOwner(world);
  const other = otherOwnerRecovery(world);
  world.w.hc.exit(OWNER_TERMINAL);
  world.w.clock.advance(world.settings.delegation.orphanTtlMs / 2);
  assert.deepEqual((await world.drive(other.collectGarbage())).reclaimedOrphans, []);
  assert.equal((await world.liveTerminals()).length, 1);
});

test("orphan gc: an owner that restarts within the window keeps its child, even from its own sweep after the terminal changed", async (t) => {
  const world = orphanWorld(t);
  const child = await idleChildOfCrashedOwner(world);
  // The same session restarts (new process, same session id) before any sweep ran.
  world.w.clock.advance(world.settings.delegation.orphanTtlMs / 2);
  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  const other = otherOwnerRecovery(world);
  pastTtl(world);
  assert.deepEqual(
    (await world.drive(other.collectGarbage())).reclaimedOrphans,
    [],
    "owner terminal is live",
  );
  // Even with the old terminal gone, the restarted owner never treats its own child as an orphan.
  world.w.hc.exit(OWNER_TERMINAL);
  assert.deepEqual((await world.drive(fresh.recovery.collectGarbage())).reclaimedOrphans, []);
  assert.equal((await world.liveTerminals()).length, 1);
  // And the child is still deliverable to it.
  assert.equal(child.alive, true);
  assert.notEqual(entryOf(world, "scout")!.state.lifecycle, "exited");
});

test("orphan gc: a result the dead owner never received survives the reclaim and is delivered once on restart", async (t) => {
  const world = orphanWorld(t);
  await world.startOwner();
  expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "long" })),
  );
  const child = world.child("scout");
  await child.startup;
  await crashSide(world.owner);
  await child.finish("written while nobody listened");
  await world.flush(4);
  assert.equal(world.seenOf("result").length, 0);

  const other = otherOwnerRecovery(world);
  world.w.hc.exit(OWNER_TERMINAL);
  pastTtl(world);
  const report = await world.drive(other.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, ["scout"], JSON.stringify(report.issues));
  const results = recordsOf(world, "scout", "result");
  assert.equal(
    results.length,
    1,
    "the real result is kept; no synthetic one for an answered request",
  );
  assert.equal(results[0]!.record.kind === "result" && results[0]!.record.outcome, "completed");

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(8);
  const seen = world.seenOf("result");
  assert.equal(seen.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.match(seen[0]!.content, /written while nobody listened/);
  await world.flush(10);
  assert.equal(world.seenOf("result").length, 1, "never delivered twice");
});

// `MailboxStore.collect` keeps a settled or exited mailbox whose owner-bound records the owner has
// not processed, however old: the owner may just be away.
test("retention after a long owner outage keeps a mailbox whose result was never delivered", async (t) => {
  const world = orphanWorld(t);
  await world.startOwner();
  expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "long" })),
  );
  const child = world.child("scout");
  await child.startup;
  await crashSide(world.owner);
  await child.finish("never seen");
  await world.flush(4);
  const other = otherOwnerRecovery(world);
  world.w.hc.exit(OWNER_TERMINAL);
  world.w.clock.advance(world.settings.mailbox.retentionMs + world.settings.delegation.orphanTtlMs);
  await world.drive(other.collectGarbage());
  world.w.clock.advance(world.settings.mailbox.retentionMs + 1);
  await world.drive(other.collectGarbage());
  assert.equal(mailboxes(world).length, 1, "the undelivered result's mailbox was removed");
  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(8);
  assert.equal(world.seenOf("result").length, 1);
});

test("orphan gc: a child whose terminal already vanished is left settled, nothing is killed", async (t) => {
  const world = orphanWorld(t);
  const child = await idleChildOfCrashedOwner(world);
  const other = otherOwnerRecovery(world);
  world.w.hc.exit(OWNER_TERMINAL);
  world.w.hc.exit(child.terminal.address);
  await world.w.hc.rm(child.terminal.address);
  pastTtl(world);
  const report = await world.drive(other.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, [], "nothing was running, so nothing was reclaimed");
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
  assert.equal(
    entryOf(world, "scout")!.state.lifecycle,
    "settled",
    "an answered child stays settled",
  );
  assert.equal(recordsOf(world, "scout", "result").length, 1, "no synthetic result added");
});
