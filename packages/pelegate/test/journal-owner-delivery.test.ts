// The owner watcher's journal path end to end (#279): the real store announcing through the real
// process journal, the real follower, the real reconcile scheduler and the real watcher. A record whose
// notice was dropped (written by a store with no journal hook, as an older build or a lost append
// leaves it) is delivered by the reconcile scan within journal.reconcileMs; with its notice it is
// delivered at the next follower poll.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { KINDS } from "../src/kinds/registry.ts";
import { createReconcileScheduler } from "../src/services/journal-reconcile.ts";
import { OwnerWatcher } from "../src/services/owner-watcher.ts";
import { createProcessJournal } from "../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { addAgent, writeResult } from "./support/messaging-world.ts";
import { serviceWorld, type ServiceWorld } from "./support/service-harness.ts";
import { settle } from "./support/status-world.ts";
import { settingsWith } from "./support/store-fixtures.ts";

type Hooks = { after(fn: () => unknown): void };

async function session(t: Hooks) {
  // The follower reads nothing in scan mode; journal and auto do not exist yet (#281).
  const settings = settingsWith({ journal: { mode: "shadow" } });
  const base = serviceWorld({ settings });
  t.after(base.cleanup);
  const journal = createProcessJournal({
    dataRoot: base.dir,
    settings: () => settings,
    clock: base.clock,
    host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
    schedule: (fn) => fn(),
  });
  t.after(() => journal.close());
  const storeWith = (notices?: typeof journal.notices) =>
    new FileMailboxStore({
      mailboxRoot: join(base.dir, "mailboxes"),
      peersRoot: join(base.dir, "peers"),
      locksDir: join(base.dir, "locks"),
      kinds: KINDS,
      settings: () => settings,
      clock: base.clock,
      logger: base.logger,
      ...(notices ? { notices } : {}),
    });
  const w: ServiceWorld = { ...base, store: storeWith(journal.notices) };
  /** The same tree written by a process whose notice never reaches the journal. */
  const unannounced: ServiceWorld = { ...base, store: storeWith() };
  const reconcile = createReconcileScheduler({
    clock: w.clock,
    logger: w.logger,
    settings,
    store: w.store,
    scopeId: w.identity.scopeId,
    follower: journal.follower,
    writerDropped: () => journal.notices.stats().dropped,
  });
  const watcher = new OwnerWatcher({
    ...w.deps,
    store: w.store,
    notifier: w.notifier,
    journal: { follower: journal.follower, reconcile },
  });
  const agent = await addAgent(w, "worker");
  await watcher.start();
  await reconcile.start();
  w.clock.advance(0);
  await settle();
  t.after(async () => {
    await watcher.stop();
    await reconcile.stop();
  });
  const poll = settings.mailbox.watchFallbackPollMs;
  return {
    w,
    unannounced,
    agent,
    poll,
    reconcileMs: settings.journal.reconcileMs,
    tick: async () => {
      w.clock.advance(poll);
      await settle();
    },
  };
}

// Mutation tried: the watcher drains nothing a batch names (`continue` for every changed mailbox).
// Fails: nothing is delivered within one poll.
test("an announced result is delivered at the next follower poll", async (t) => {
  const s = await session(t);
  await writeResult(s.w, s.agent, { text: "announced" });
  await s.tick();
  assert.deepEqual(
    s.w.notifier.delivered.map((n) => n.kind),
    ["result"],
  );
});

// The fault test of the done check. Mutation tried: the watcher ignores reconcile scans (#reconciled
// returns at once). Fails: the record is still undelivered at journal.reconcileMs.
test("a result whose notice was dropped is delivered within journal.reconcileMs", async (t) => {
  const s = await session(t);
  const writtenAt = s.w.clock.now();
  await writeResult(s.unannounced, s.agent, { text: "its notice never reached the journal" });
  for (let at = s.poll; at < s.reconcileMs; at += s.poll) await s.tick();
  assert.equal(s.w.notifier.delivered.length, 0, "the follower's polls named nothing");
  s.w.clock.advance(s.reconcileMs - (s.w.clock.now() - writtenAt));
  await settle();
  assert.deepEqual(
    s.w.notifier.delivered.map((n) => n.kind),
    ["result"],
  );
  assert.ok(s.w.clock.now() - writtenAt <= s.reconcileMs, "within the reconcile bound");
  assert.equal(s.w.logger.at("error").length, 0);
});
