// The owner watcher's discovery end to end (#279): the real store announcing through the real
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
import { nodeWatchDir, type WatchDir } from "../src/store/journal-follower.ts";
import { createProcessJournal } from "../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { appendWakesEarly } from "./support/journal-series-fixtures.ts";
import { addAgent, writeResult } from "./support/messaging-world.ts";
import { serviceWorld, type ServiceWorld } from "./support/service-harness.ts";
import { settle } from "./support/status-world.ts";
import { settingsWith } from "./support/store-fixtures.ts";
import { waitFor } from "./support/wait.ts";

type Hooks = { after(fn: () => unknown): void };

async function session(t: Hooks) {
  const settings = settingsWith();
  // Counts the follower's directory-watch events, so a test can wait for one instead of for time.
  let watchEvents = 0;
  const watchDir: WatchDir = (dir, onEvent, onError) =>
    nodeWatchDir(
      dir,
      () => {
        watchEvents++;
        onEvent();
      },
      onError,
    );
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
    watchDir,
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
    watchEvents: () => watchEvents,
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

// #310: on one host the follower's watch on the journal reads the notice before the poll's timer,
// where an append wakes it (Linux, `APPEND_WAKES_EARLY`; docs/design-mailbox-journal.md section 5.4).
// FSEvents on macOS does not report an append to the open segment, so there the notice is read at
// the watcher's timer poll, and this checks only that it is delivered once by then. In a session a
// write made just before the hold set up the watches is read by the early poll the new watches ask
// for; here the fake clock runs that early poll before the write, so only a watch event remains.
// Mutations tried: the watcher takes no `wakeOnChange` hold; `nodeWatchDir` returns a watch that
// never fires. Both fail on Linux: nothing is delivered before the watcher's timer poll.
test("an announced result is delivered before the poll interval, through the same-host watch", async (t) => {
  const s = await session(t);
  const step = s.w.settings.journal.wakeMinIntervalMs;
  // The early poll that setting up the watches asks for runs first, so it cannot be what reads the
  // notice; the watcher's timer then polls next at `start - step + poll`.
  s.w.clock.advance(step);
  await settle();
  const start = s.w.clock.now();
  const bound = s.poll - 2 * step;
  const eventsBefore = s.watchEvents();
  await writeResult(s.w, s.agent, { text: "announced" });
  if (appendWakesEarly) {
    // Owner time stands still until the follower's watch reports the append, however long that takes
    // (the wait is for the event, not for a duration); then one early-poll spacing runs the poll it
    // asked for, and delivery (real file reads) is awaited. Only owner time is asserted below.
    await waitFor(() => s.watchEvents() > eventsBefore, {
      what: "the watch event for the appended notice",
    });
    s.w.clock.advance(step);
    await waitFor(() => s.w.notifier.delivered.length > 0, {
      what: "the early poll the watch event asked for to deliver the result",
    });
  } else {
    await s.tick();
  }
  assert.deepEqual(
    s.w.notifier.delivered.map((n) => n.kind),
    ["result"],
  );
  if (appendWakesEarly)
    assert.ok(s.w.clock.now() - start <= bound, "before the watcher's timer poll");
  else assert.ok(s.w.clock.now() - start <= s.poll, "by the watcher's timer poll");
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
