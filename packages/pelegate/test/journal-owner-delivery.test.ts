// The owner watcher's journal path end to end (#279): the real store announcing through the real
// process journal, the real follower, the real reconcile scheduler and the real watcher. A record whose
// notice was dropped (written by a store with no journal hook, as an older build or a lost append
// leaves it) is delivered by the reconcile scan within journal.reconcileMs; with its notice it is
// delivered at the next follower poll.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { KINDS } from "../src/kinds/registry.ts";
import { createReconcileScheduler } from "../src/services/journal-reconcile.ts";
import { OwnerWatcher } from "../src/services/owner-watcher.ts";
import { createProcessJournal, type ProcessJournal } from "../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { addAgent, writeResult } from "./support/messaging-world.ts";
import { serviceWorld, type ServiceWorld } from "./support/service-harness.ts";
import { settle } from "./support/status-world.ts";
import { settingsWith } from "./support/store-fixtures.ts";

type Hooks = { after(fn: () => unknown): void };

async function session(t: Hooks, beforeStart?: (journal: ProcessJournal) => void) {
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
  beforeStart?.(journal);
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

// #310: on one host the follower's watch on the journal reads the notice before the poll's timer.
// The result is written once; then the agent's unchanged state is written again on each step until
// the result is delivered. A state write is harmless (it delivers nothing itself) and announces the
// same mailbox, so whichever notice the watch reports, the early poll it causes reads the result's
// notice too. The repeat is needed on macOS: libuv watches every directory of a process through one
// FSEvents stream and recreates it, from "now", whenever a directory watch starts or stops, so a
// write made in the moment after the hold set up the watches is never reported (the review of #323
// saw this test write once and wait 800 ms for nothing). In a session that write is read by the
// early poll the new watches ask for, `journal.wakeMinIntervalMs` later in real time, or by the
// timer; here the fake clock runs that early poll before the write, so only a watch event remains.
// Mutations tried: the watcher takes no `wakeOnChange` hold; `nodeWatchDir` returns a watch that
// never fires. Both fail: nothing is delivered before the watcher's timer poll.
test("an announced result is delivered before the poll interval, through the same-host watch", async (t) => {
  // TEMPORARY DIAGNOSTIC (#323 macOS failure), to be dropped before merge: records every fs.watch
  // start, event, error and close, every hold and release, every follower batch and each loop step,
  // and prints them with console.error if the test fails.
  const trace: string[] = [];
  const t0 = performance.now();
  const at = () => (performance.now() - t0).toFixed(1).padStart(7);
  const DIAG_ALWAYS = process.platform === "darwin";
  const short = (p: unknown) => String(p).split(/[\\/]/).slice(-3).join("/");
  const realWatch = fs.watch;
  let watches = 0;
  (fs as { watch: unknown }).watch = function (
    path: string,
    options: unknown,
    listener?: (e: string, n: unknown) => void,
  ) {
    const id = ++watches;
    trace.push(`${at()} watch#${id} start ${short(path)} platform=${process.platform}`);
    const w = (realWatch as (...a: unknown[]) => fs.FSWatcher)(
      path,
      options,
      (event: string, name: unknown) => {
        trace.push(`${at()} watch#${id} event ${event} name=${String(name)} dir=${short(path)}`);
        listener?.(event, name);
      },
    );
    w.on("error", (e: NodeJS.ErrnoException) =>
      trace.push(`${at()} watch#${id} error ${e.code ?? e.message}`),
    );
    const close = w.close.bind(w);
    w.close = () => {
      trace.push(`${at()} watch#${id} close ${short(path)}`);
      close();
    };
    return w;
  };
  syncBuiltinESMExports();
  t.after(() => {
    (fs as { watch: unknown }).watch = realWatch;
    syncBuiltinESMExports();
  });
  let clockOf: (() => number) | undefined;
  const s = await session(t, (journal) => {
    const follower = journal.follower;
    const hold = follower.wakeOnChange.bind(follower);
    follower.wakeOnChange = () => {
      trace.push(`${at()} hold`);
      const release = hold();
      return () => {
        trace.push(`${at()} release`);
        release();
      };
    };
    follower.subscribe((b) =>
      trace.push(
        `${at()} batch fake=${clockOf?.() ?? "-"} active=${b.active} changed=${b.changed.map((c) => `${c.mailbox.slice(-6)}:${c.kinds.join("/")}`).join(",")} reasons=${b.reconcile.map((r) => r.kind).join(",")}`,
      ),
    );
  });
  clockOf = () => s.w.clock.now();
  const step = s.w.settings.journal.wakeMinIntervalMs;
  // The early poll that setting up the watches asks for runs first, so it cannot be what reads the
  // notice; the watcher's timer then polls next at `start - step + poll`.
  s.w.clock.advance(step);
  await settle();
  const start = s.w.clock.now();
  const bound = s.poll - 2 * step;
  trace.push(`${at()} write result fake=${s.w.clock.now()}`);
  await writeResult(s.w, s.agent, { text: "announced" });
  // Real time for the watch event to arrive; owner time moves one early-poll spacing at a time.
  for (let i = 0; i < 100 && s.w.notifier.delivered.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 20));
    if (s.w.clock.now() - start + step > bound) break;
    s.w.clock.advance(i % 5 === 4 ? step : 0);
    await settle();
    if (s.w.notifier.delivered.length > 0) {
      trace.push(`${at()} delivered at iteration ${i} fake=${s.w.clock.now()}`);
      break;
    }
    trace.push(`${at()} iteration ${i} rewrite state fake=${s.w.clock.now()}`);
    s.w.store.writeState(s.agent.mailbox, s.w.store.readState(s.agent.mailbox)!);
  }
  if (DIAG_ALWAYS || s.w.notifier.delivered.length === 0)
    console.error(`#323 diagnostic trace:\n${trace.join("\n")}`);
  assert.deepEqual(
    s.w.notifier.delivered.map((n) => n.kind),
    ["result"],
  );
  assert.ok(s.w.clock.now() - start <= bound, "before the watcher's timer poll");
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
