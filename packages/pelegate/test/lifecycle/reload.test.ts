// Scenario 6: /reload (stop, then fresh instances) in the middle of a delivery and of a launch.

import assert from "node:assert/strict";
import { readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { settingsWith } from "../support/store-fixtures.ts";
import { expectFailure, expectOk, lifecycleWorld } from "../support/lifecycle-world.ts";

// A real fs.watch event can arrive between two fake-clock advances (macOS reports setup writes late).
// The second case injects one on purpose, so the test fails if the world's store watches for real (#265).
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
      const now = new Date();
      for (const dir of [root, ...readdirSync(root).map((name) => join(root, name))])
        utimesSync(dir, now, now);
      await new Promise((resolve) => setTimeout(resolve, 100));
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
