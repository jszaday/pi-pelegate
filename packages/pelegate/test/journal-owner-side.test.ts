// The owner side in journal mode, end to end (#281, docs/design-mailbox-journal.md sections
// 5.6 and 7.2): `OwnerSide` as the roots build it, over the real store announcing through a real
// process journal, the real follower, reconcile scheduler, discovery mode, owner watcher and status
// tracker. A child that announces is stood in for by a second store with a process journal of its
// own; an older build by a store with no journal hook.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { JournalSubscriber } from "../src/ports/journal-follower.ts";
import type { Settings } from "../src/settings/schema.ts";
import { KINDS } from "../src/kinds/registry.ts";
import { OwnerSide, type OwnerSideInput } from "../src/runtime/owner-side.ts";
import { createProcessJournal, type ProcessJournal } from "../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { serviceWorld, type ServiceWorld } from "./support/service-harness.ts";
import { FakeSessions, launchAgent, settle } from "./support/status-world.ts";
import { settingsWith } from "./support/store-fixtures.ts";

type Hooks = { after(fn: () => unknown): void; mock: test.TestContext["mock"] };

function processJournal(
  t: Hooks,
  w: ServiceWorld,
  settings: Settings,
  schedule: (fn: () => void) => void = (fn) => fn(),
): ProcessJournal {
  const journal = createProcessJournal({
    dataRoot: w.dir,
    settings: () => settings,
    clock: w.clock,
    host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
    schedule,
  });
  t.after(() => journal.close());
  return journal;
}

function storeOf(w: ServiceWorld, settings: Settings, journal?: ProcessJournal): FileMailboxStore {
  return new FileMailboxStore({
    mailboxRoot: join(w.dir, "mailboxes"),
    peersRoot: join(w.dir, "peers"),
    locksDir: join(w.dir, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock: w.clock,
    logger: w.logger,
    ...(journal ? { notices: journal.notices } : {}),
  });
}

async function ownerSide(t: Hooks, patch: Parameters<typeof settingsWith>[0] = {}) {
  const settings = settingsWith({ ...patch, journal: { ...patch.journal, mode: "journal" } });
  const base = serviceWorld({ settings });
  t.after(base.cleanup);
  /** The owner's own notifier drains when `drain()` is called, so a test can fill its queue. */
  const queued: (() => void)[] = [];
  const drain = () => {
    for (const fn of queued.splice(0)) fn();
  };
  const journal = processJournal(t, base, settings, (fn) => void queued.push(fn));
  const w: ServiceWorld = { ...base, store: storeOf(base, settings, journal) };
  // The child's process, which announces through a series of its own.
  const childJournal = processJournal(t, base, settings);
  const child = storeOf(base, settings, childJournal);
  // An older build writing the same tree: no notice ever.
  const older = storeOf(base, settings);
  const agent = await launchAgent(w, { label: "worker", state: { contextPercent: 5 } });
  drain(); // the journal exists before the owner starts
  // Spy on the process follower: who subscribes.
  const subscribers = new Set<JournalSubscriber>();
  const follower = journal.follower;
  const spied: ProcessJournal = {
    ...journal,
    follower: {
      subscribe: (fn) => {
        subscribers.add(fn);
        const off = follower.subscribe(fn);
        return () => {
          subscribers.delete(fn);
          off();
        };
      },
      poll: () => follower.poll(),
      close: () => follower.close(),
    },
  };
  const opened: string[] = [];
  const closed: string[] = [];
  const realWatchAll = w.store.watchAll.bind(w.store);
  w.store.watchAll = (fn, options) => {
    opened.push("watchAll");
    const off = realWatchAll(fn, options);
    return () => {
      closed.push("watchAll");
      off();
    };
  };
  /** Scans the reconcile scheduler ran (other services scan the scope too). */
  const scans: number[] = [];
  const realScan = w.store.scan.bind(w.store);
  w.store.scan = (...args: Parameters<typeof realScan>) => {
    if (/journal-reconcile\.ts/.test(new Error().stack ?? "")) scans.push(w.clock.now());
    return realScan(...args);
  };
  const side = new OwnerSide({
    common: { ...w.deps, settings },
    hc: w.hc,
    stores: {
      dataRoot: w.dir,
      store: w.store,
      evidence: w.evidence,
      sessions: new FakeSessions() as never,
      journal: spied,
    },
    notifier: w.notifier,
    catalog: {} as never,
    deps: { host: {} } as never,
    ownerModel: () => undefined,
    retention: false,
  } satisfies OwnerSideInput);
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    await side.stopServices();
  });
  await side.start(abort.signal);
  // The scheduler's start scan, and the full status read it asks for.
  await w.clock.advanceAsync(settings.ui.statusReloadCoalesceMs);
  await settle();
  const row = () => side.status.snapshot().agents.find((a) => a.label === "worker");
  const tick = async (ms = settings.mailbox.watchFallbackPollMs) => {
    drain();
    await w.clock.advanceAsync(ms);
    drain();
    await settle();
  };
  return {
    w,
    settings,
    side,
    agent,
    child,
    older,
    journal,
    drain,
    subscribers,
    opened,
    closed,
    scans,
    row,
    tick,
  };
}

// The wiring of the checklist on #281: one scheduler, the journal to both consumers with no
// shadow, the start order and the stop. Mutations tried: the status tracker built without
// `journal` (it opens the store watch: `opened` fails); the scheduler not started (no start scan:
// `scans` fails); the scheduler not stopped in stopServices (the interval still scans after stop).
{
  test("owner side: journal mode wires both consumers to the follower and one reconcile scheduler, with no shadow", async (t) => {
    const s = await ownerSide(t);
    assert.equal(
      s.subscribers.size,
      4,
      "the journal alerts, the status tracker, the owner watcher and the reconcile scheduler",
    );
    assert.deepEqual(s.opened, [], "an active journal: no store watch");
    assert.equal(s.scans.length, 1, "the scheduler's start scan, once, for both consumers");
    await s.tick(s.settings.journal.reconcileMs);
    assert.equal(s.scans.length, 2, "and every journal.reconcileMs");
    await s.side.stopServices();
    assert.equal(s.subscribers.size, 0, "stopServices unsubscribes every one");
    await s.tick(s.settings.journal.reconcileMs * 2);
    assert.equal(s.scans.length, 2, "and stops the scheduler");
    assert.equal(existsSync(join(s.w.dir, "journal", "stats")), false, "no shadow wrote counters");
    assert.equal(
      s.w.logger.at("info").some((l) => /journal shadow: summary/.test(l.message)),
      false,
      "and none logged a summary",
    );
  });
}

// The test gap of the checklist (item 10). Mutations tried: the tracker not given `journal` (the
// row waits for the reconcile scan), and the follower's poll never driven (the same).
test("owner side: a child's journal notice reaches its status row at the next follower poll", async (t) => {
  const s = await ownerSide(t);
  assert.equal(s.row()?.contextPercent, 5);
  s.child.writeState(s.agent.mailbox, {
    ...s.agent.state,
    contextPercent: 40,
    updatedAt: s.w.clock.now(),
  });
  await s.tick(); // one follower poll
  await s.tick(s.settings.ui.statusReloadCoalesceMs);
  assert.equal(s.row()?.contextPercent, 40, "the notice named the mailbox, the row re-read it");
  assert.deepEqual(s.opened, [], "with no store watch");
});

test("control: the same state write with no notice waits for the reconcile scan", async (t) => {
  const s = await ownerSide(t);
  s.older.writeState(s.agent.mailbox, {
    ...s.agent.state,
    contextPercent: 40,
    updatedAt: s.w.clock.now(),
  });
  await s.tick();
  await s.tick(s.settings.ui.statusReloadCoalesceMs);
  assert.equal(s.row()?.contextPercent, 5, "no notice, no store watch: nothing yet");
  await s.tick(s.settings.journal.reconcileMs);
  assert.equal(s.row()?.contextPercent, 40, "the reconcile scan finds it");
});

// The unannounced-writer test of the done check, end to end: an older build's write is found by
// the reconcile scan and the user is alerted once; discovery never changes. Mutations tried: the
// alerts not built or not started (no alert); the alerts not given the owner's notifier (the alert
// goes nowhere). The control is the same traffic announced by a child of this build.
test("owner side: an older-build writer is found by the reconcile scan and alerted once; nothing opens a store watch", async (t) => {
  for (const older of [false, true]) {
    const s = await ownerSide(t);
    const { reconcileMs, registryStaleMs } = s.settings.journal;
    const writer = older ? s.older : s.child;
    for (let i = 0; i < 3; i++) {
      writer.writeState(s.agent.mailbox, {
        ...s.agent.state,
        contextPercent: 10 + i,
        updatedAt: s.w.clock.now(),
      });
      await s.tick(reconcileMs);
    }
    await s.tick(registryStaleMs);
    assert.equal(s.row()?.contextPercent, 12, "every write found");
    const alerts = s.w.notifier.alerts.filter((a) => /does not announce/.test(a.text));
    assert.equal(alerts.length, older ? 1 : 0, `older: ${older}`);
    assert.equal(s.side.journalAlerts?.stats().unannounced, older ? 3 : 0);
    assert.deepEqual(s.opened, [], "no second discovery path");
  }
});

// writerDropped: this process's own dropped notices are a recovery trigger (#278), so OwnerSide must
// hand the scheduler the notifier's count. Mutation: the count not passed (no scan until the
// interval).
test("owner side: notices this process dropped trigger a reconcile scan at the next follower poll", async (t) => {
  for (const overflow of [false, true]) {
    const s = await ownerSide(t, { journal: { queueMaxNotices: 16 } });
    const before = s.scans.length;
    // One turn of the owner's own store writes, past the queue's bound when `overflow`.
    for (let i = 0; i < (overflow ? 20 : 4); i++)
      s.w.store.writeState(s.agent.mailbox, {
        ...s.agent.state,
        contextPercent: 10 + i,
        updatedAt: s.w.clock.now(),
      });
    assert.equal(s.journal.notices.stats().dropped > 0, overflow);
    await s.tick();
    await s.tick();
    assert.equal(
      s.scans.length - before,
      overflow ? 1 : 0,
      overflow ? "a recovery scan for the drops" : "control: no drop, no scan before the interval",
    );
  }
});

// The owner watcher names the mailbox it marked, and the root passes the name on, so the status
// view re-reads that agent alone (#211). Mutation: the root's onMarked calls the anonymous read.
test("owner side: a processed mark re-reads the marked agent by name", async (t) => {
  const s = await ownerSide(t);
  const named: unknown[] = [];
  const real = s.side.status.noteMailboxChange.bind(s.side.status);
  s.side.status.noteMailboxChange = (mailbox?: Parameters<typeof real>[0]) => {
    named.push(mailbox);
    real(mailbox);
  };
  const ids = s.w.identity;
  const id = randomUUID();
  await s.child.append(s.agent.mailbox, "result", {
    version: 1,
    id,
    runId: s.agent.runId,
    ownerSessionId: ids.sessionId,
    scopeId: ids.scopeId,
    label: s.agent.label,
    createdAt: s.w.clock.now(),
    kind: "result",
    requestId: s.agent.requestId!,
    piSessionId: "child-session",
    outcome: "completed",
    text: "done",
    completedAt: s.w.clock.now(),
  });
  await s.tick();
  await s.tick(s.settings.mailbox.noticeCoalesceMs);
  assert.ok(named.includes(s.agent.mailbox), JSON.stringify(named));
  // The child's notice names it too; the mark must not add an anonymous read of every agent.
  assert.ok(!named.includes(undefined), "no anonymous read");
  assert.equal(s.w.store.isProcessed(s.agent.mailbox, "owner", id), true, "the result was marked");
});
