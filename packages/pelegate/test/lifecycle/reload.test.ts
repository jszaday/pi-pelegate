// Scenario 6: /reload (stop, then fresh instances) in the middle of a delivery and of a launch.

import assert from "node:assert/strict";
import fs, { readdirSync, utimesSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { settingsWith } from "../support/store-fixtures.ts";
import { expectFailure, expectOk, lifecycleWorld } from "../support/lifecycle-world.ts";
import { waitFor } from "../support/wait.ts";

/** Node's own fs.watch, taken before `lifecycleWorld` silences it for the code under test. */
const realWatch = fs.watch;

/**
 * Touches each directory until a real watch on it has reported that, so the late event has been
 * delivered to the process's watchers, and would reach the world's store if it watched for real.
 */
async function deliverLateWatchEvents(dirs: readonly string[]): Promise<void> {
  const reported = new Set<string>();
  const watchers = dirs.map((dir) =>
    realWatch(dir, { persistent: false }, (_event, name) => {
      if (name === basename(dir)) reported.add(dir);
    }),
  );
  try {
    await waitFor(
      () => {
        if (reported.size === dirs.length) return true;
        // Repeated: FSEvents on macOS can miss a change made just after its watch was set up.
        const now = new Date();
        for (const dir of dirs) if (!reported.has(dir)) utimesSync(dir, now, now);
        return false;
      },
      { what: "the late watch event of every mailbox directory" },
    );
  } finally {
    for (const watcher of watchers) watcher.close();
  }
}

// A real fs.watch event can arrive between two fake-clock advances (macOS reports setup writes late).
// The second case delivers one on purpose (#265), and waits until a real watch has reported it. The
// owner watcher now reads the journal, so lifecycle-world's silencing of fs.watch no longer decides
// the outcome: this case passes without it too.
// TODO(#449): the late-event case proves nothing about late events today; it only runs the reload
// scenario with one delivered to real watches beside it.
for (const lateWatchEvent of [false, true]) {
  test(`reload with a notice held in the coalescing window: delivered once, never twice (late watch event: ${lateWatchEvent})`, async (t) => {
    const world = lifecycleWorld(t, { settings: settingsWith() });
    assert.ok(
      world.settings.mailbox.noticeCoalesceMs > 0,
      "this scenario needs a coalescing window",
    );
    await world.startOwner();
    expectOk(
      await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "job" })),
    );
    expectOk(
      await world.drive(
        world.owner.delegation.delegate({
          definition: "scout",
          task: "other",
          label: "other",
        }),
      ),
    );
    const child = world.child("scout");
    const other = world.child("other");
    await child.startup;
    await other.startup;
    await world.flush();
    await child.finish("all done");
    if (lateWatchEvent) {
      const root = join(world.w.dir, "mailboxes");
      await deliverLateWatchEvents([root, ...readdirSync(root).map((name) => join(root, name))]);
      await world.settle();
    }
    // The watcher hands the notice to the coalescer; the window has not closed yet.
    world.w.clock.advance(world.settings.mailbox.watchFallbackPollMs);
    await world.settle();
    assert.equal(world.seen().length, 0, "held in the coalescing window");

    const old = world.owner;
    await world.stopOwner(old);
    assert.equal(world.seen().length, 1, "shutdown flushes what is held");
    const fresh = world.buildOwner();
    await world.startOwner(fresh);
    await world.flush(8);
    assert.equal(world.seen().length, 1, "the fresh instance does not deliver it again");
    // The old instances are inert: a new record is delivered once, by the fresh instance only.
    expectOk(await other.runtime.notifyOwner({ text: "after reload" }));
    await world.flush(8);
    assert.equal(world.seenOf("ownerMessage").length, 1);
    assert.deepEqual(world.writesAfterStop(old), [], "a stopped instance wrote to the store");
    assert.deepEqual(world.w.logger.at("error"), []);
  });
}

test("reload while the child's startup is awaited: rolled back, no terminal, no mailbox", async (t) => {
  const world = lifecycleWorld(t, { childMode: "silent" });
  await world.startOwner();
  const old = world.owner;
  const pending = old.delegation.delegate({
    definition: "scout",
    task: "job",
    label: "slow",
  });
  await world.settle();
  assert.equal((await world.liveTerminals()).length, 1, "the child terminal exists while waiting");
  await world.stopOwner(old);
  const outcome = await world.drive(pending);
  expectFailure(outcome, "aborted");
  assert.deepEqual(await world.liveTerminals(), [], "no orphan terminal");
  assert.deepEqual(world.w.store.scan(world.w.identity.scopeId).entries, [], "no mailbox");
  // The rollback is the aborted call's own work; once it returned the old instance stays silent.
  const returned = world.writes.length;
  await world.flush(8);
  assert.deepEqual(world.writes.slice(returned), [], "no write after the call returned");

  // The fresh instance may use the label at once.
  world.childMode = "run";
  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  expectOk(
    await world.drive(
      fresh.delegation.delegate({
        definition: "scout",
        task: "job",
        label: "slow",
      }),
    ),
  );
  await world.flush();
  assert.equal(world.seen().length, 0, "no spurious notice");
});

test("negative control: the write log sees a call made through a stopped instance", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "job" })),
  );
  await world.child("scout").startup;
  const old = world.owner;
  await world.stopOwner(old);
  await old.messaging.steer({ agent: "scout", message: "late" });
  assert.ok(world.writesAfterStop(old).length > 0);
});
