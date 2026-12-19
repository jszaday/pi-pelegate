// The owner side in journal mode, end to end (#281, docs/design-mailbox-journal.md sections
// 5.6 and 7.2): `OwnerSide` as the roots build it, over the real store announcing through a real
// process journal, the real follower, reconcile scheduler, discovery mode, owner watcher and status
// tracker. A child that announces is stood in for by a second store with a process journal of its
// own; an older build by a store with no journal hook.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import type { JournalSubscriber } from "../src/ports/journal-follower.ts";
import type { Settings } from "../src/settings/schema.ts";
import { KINDS } from "../src/kinds/registry.ts";
import { OwnerSide, type OwnerSideInput } from "../src/runtime/owner-side.ts";
import { unannouncedWaitMs } from "../src/services/journal-alerts.ts";
import {
  createProcessJournal,
  journalSeriesLockPath,
  type ProcessJournal,
} from "../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { HOST, writeRegistry } from "./support/journal-series-fixtures.ts";
import { serviceWorld, type ServiceWorld } from "./support/service-harness.ts";
import { FakeSessions, launchAgent, settle } from "./support/status-world.ts";
import { settingsWith } from "./support/store-fixtures.ts";

/**
 * Owner time until a change a reconcile scan found is judged: the alerts' wait, then the follower
 * batch that runs the judgement, up to one poll later (#310's early polls move the poll's phase).
 */
const judged = (settings: Settings): number =>
  unannouncedWaitMs(settings) + settings.mailbox.watchFallbackPollMs;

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

/**
 * `fresh`: the agent is launched by a store with no journal hook, so the data root has no journal
 * until the first announced write after the owner starts (a fresh data root).
 */
async function ownerSide(
  t: Hooks,
  patch: Parameters<typeof settingsWith>[0] = {},
  options: { fresh?: boolean; startTime?: number } = {},
) {
  const settings = settingsWith({ ...patch, journal: { ...patch.journal, mode: "journal" } });
  const base = serviceWorld({ settings, startTime: options.startTime });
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
  const agent = await launchAgent(options.fresh ? { ...base, store: older } : w, {
    label: "worker",
    state: { contextPercent: 5 },
  });
  if (!options.fresh) drain(); // the journal exists before the owner starts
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
      wakeOnChange: () => follower.wakeOnChange(),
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

// The wiring of the checklist on #281: one scheduler, the journal to both consumers, the start
// order and the stop. Mutations tried: the status tracker built without
// `journal` (it opens the store watch: `opened` fails); the scheduler not started (no start scan:
// `scans` fails); the scheduler not stopped in stopServices (the interval still scans after stop).
{
  test("owner side: journal mode wires both consumers to the follower and one reconcile scheduler", async (t) => {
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
    const { reconcileMs } = s.settings.journal;
    const writer = older ? s.older : s.child;
    for (let i = 0; i < 3; i++) {
      writer.writeState(s.agent.mailbox, {
        ...s.agent.state,
        contextPercent: 10 + i,
        updatedAt: s.w.clock.now(),
      });
      await s.tick(reconcileMs);
    }
    await s.tick(judged(s.settings));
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

/** A result record from the agent to its owner. */
function resultOf(s: Awaited<ReturnType<typeof ownerSide>>, id = randomUUID()) {
  return {
    version: 1 as const,
    id,
    runId: s.agent.runId,
    ownerSessionId: s.w.identity.sessionId,
    scopeId: s.w.identity.scopeId,
    label: s.agent.label,
    createdAt: s.w.clock.now(),
    kind: "result" as const,
    requestId: s.agent.requestId!,
    piSessionId: "child-session",
    outcome: "completed" as const,
    text: "done",
    completedAt: s.w.clock.now(),
  };
}

// The #281 cold review: OwnerSide must give the alerts the registry. A write no notice announced,
// on a data root where a writer of this host has a fresh presence record and a series lock naming
// a process that has exited, is that dead writer's lost notice, not an older version's. Mutation:
// OwnerSide builds the alerts without `attribution` (the change alerts). The control is the same
// write with no such record: alerted.
test("owner side: a same-host writer proven dead by its series lock excuses an unannounced change", async (t) => {
  for (const dead of [true, false]) {
    const s = await ownerSide(t);
    if (dead) {
      const pid = spawnSync(process.execPath, ["-e", ""]).pid;
      assert.ok(pid, "spawned a short-lived process");
      const runId = randomUUID();
      writeRegistry(join(s.w.dir, "journal"), "killed", {
        refreshedAt: s.w.clock.now(),
        dropped: 0,
        runId,
        pid,
      });
      const lock = journalSeriesLockPath(s.journal.locksDir, HOST, "killed");
      mkdirSync(lock, { recursive: true });
      const id = randomUUID();
      writeFileSync(join(lock, `${pid}-${id}`), JSON.stringify({ pid, id, runId, hostId: HOST }));
    }
    s.older.writeState(s.agent.mailbox, {
      ...s.agent.state,
      contextPercent: 40,
      updatedAt: s.w.clock.now(),
    });
    await s.tick(s.settings.journal.reconcileMs);
    await s.tick(judged(s.settings));
    assert.equal(s.row()?.contextPercent, 40, "found by the reconcile scan either way");
    const stats = s.side.journalAlerts?.stats();
    assert.deepEqual(
      { unannounced: stats?.unannounced, unattributed: stats?.unattributed },
      dead ? { unannounced: 0, unattributed: 1 } : { unannounced: 1, unattributed: 0 },
      `dead: ${dead}`,
    );
    assert.equal(
      s.w.notifier.alerts.filter((a) => /does not announce/.test(a.text)).length,
      dead ? 0 : 1,
    );
  }
});

// The #281 cold review's end-to-end checks. A data root with no journal when the owner starts (the
// first session after an upgrade) still delivers at the follower's polls, and the journal's
// appearance alerts nothing.
test("owner side: on a data root with no journal at start, a child's result is delivered at the next polls and nothing is alerted", async (t) => {
  const s = await ownerSide(t, {}, { fresh: true });
  assert.equal(existsSync(join(s.w.dir, "journal", "format.json")), false, "no marker at start");
  const id = randomUUID();
  await s.child.append(s.agent.mailbox, "result", resultOf(s, id));
  for (let i = 0; i < 5; i++) await s.tick();
  await s.tick(s.settings.mailbox.noticeCoalesceMs);
  assert.equal(
    s.w.store.isProcessed(s.agent.mailbox, "owner", id),
    true,
    "delivered well before journal.reconcileMs",
  );
  await s.tick(s.settings.journal.reconcileMs * 3 + judged(s.settings));
  assert.deepEqual(s.w.notifier.alerts, []);
});

// No false alarm on an up-to-date tree: every kind of announced change the owner sees, from the
// owner itself, a child and a restarted child, across reconcile scans. Mutations it catches: a
// notice kind that no longer explains its change (the kind table), a removal or reset compared as
// unannounced.
test("owner side: announced traffic of every kind alerts nothing", async (t) => {
  const s = await ownerSide(t);
  const { reconcileMs } = s.settings.journal;
  const state = (n: number, label = s.agent.state.label) => ({
    ...s.agent.state,
    label,
    contextPercent: n,
    updatedAt: s.w.clock.now(),
  });
  s.w.store.writeState(s.agent.mailbox, state(7)); // the owner's own write
  await s.tick(reconcileMs);
  await s.child.append(s.agent.mailbox, "result", resultOf(s));
  s.child.writeState(s.agent.mailbox, state(8));
  await s.tick(reconcileMs);
  // A restarted child: a new series mid-session.
  const restarted = storeOf(s.w, s.settings, processJournal(t, s.w, s.settings));
  restarted.writeState(s.agent.mailbox, state(9));
  await s.tick(reconcileMs);
  // A second agent, then its removal, and a reset of the first.
  const other = s.w.store.locate(s.w.identity.scopeId, "other");
  restarted.claim(other)();
  restarted.writeState(other, state(10, "other"));
  await s.tick(reconcileMs);
  restarted.remove(other);
  await s.tick(reconcileMs);
  restarted.reset(s.agent.mailbox);
  await s.tick(reconcileMs);
  restarted.writeState(s.agent.mailbox, state(11));
  await s.tick(reconcileMs + judged(s.settings));
  await s.tick(reconcileMs);
  assert.equal(s.side.journalAlerts?.stats().unannounced, 0);
  assert.deepEqual(s.w.notifier.alerts, []);
});

// Dropped notices from real writer processes (#271, ported from the shadow's tests by #320). A child
// of this build writes the state of new mailboxes in the owner's scope and loses some notices: a
// queue overflow or a failing journal, then close() at once. Its presence record, kept with
// `closedAt` as evidence, must turn those changes into a reconcile reason, so the user is not told
// to update pelegate. A child killed with notices still queued records nothing: those changes are
// unannounced unless the child was of this host, where its series lock proves it dead (#291); of
// another host it cannot be proven dead (the known residual, #315). Mutations killed: the follower
// ignoring a record that carries `closedAt` (overflow), and raising no reason for a writer that
// newly reports `failing` (failing).
/** More owner time than a drop or agreement run spends: about ten reconcile intervals at most. */
const OWNER_HEAD_START_MS = 1_200_000;
const DROP_CHILD = new URL("./support/journal-drop-child.fixture.ts", import.meta.url).pathname;

async function dropRun(
  t: test.TestContext,
  mode: "overflow-close" | "failing-close" | "kill",
  hostId = HOST,
) {
  // The owner's clock starts behind the real time by more than the owner time it runs before the
  // burst, then catches up with it: the child's registry times stay fresh on the owner's clock, so
  // its series is never skipped as quiet and its closed record is read.
  const s = await ownerSide(t, {}, { startTime: Date.now() - OWNER_HEAD_START_MS });
  const proc = spawn(
    process.execPath,
    [DROP_CHILD, s.w.dir, s.w.identity.scopeId, s.w.identity.sessionId, hostId, mode],
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  t.after(() => proc.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  proc.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const exited = new Promise<NodeJS.Signals | null>((resolve) =>
    proc.on("exit", (_code, signal) => resolve(signal)),
  );
  const deadline = Date.now() + 30_000;
  while (!stdout.includes("ready\n")) {
    assert.ok(Date.now() < deadline, `child never ready: ${stdout} ${stderr}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  // The owner sees the child's new series and its first mailbox, and the scan that reason starts,
  // before the burst: what follows is judged by counted scans only.
  for (let i = 0; i < 2; i++) await s.tick(s.settings.journal.reconcileMs);
  await s.tick(judged(s.settings));
  assert.ok(s.w.clock.now() < Date.now(), "the owner is still behind the real time");
  const before = s.side.journalAlerts!.stats();
  assert.deepEqual(
    { unannounced: before.unannounced, unattributed: before.unattributed },
    { unannounced: 0, unattributed: 0 },
    "the child's announced first write is explained",
  );
  proc.stdin.end("go\n");
  const signal = await exited;
  const line = stdout.trim().split("\n").pop() ?? "";
  assert.ok(line.startsWith("{"), `child output: ${stdout} ${stderr}`);
  const child = JSON.parse(line) as {
    mailboxes: string[];
    stats: { written: number; dropped: number };
  };
  // The owner catches up with the real time the child took, then runs past a reconcile scan and
  // the wait before a change no notice explained is judged.
  await s.tick(Math.max(0, Date.now() - s.w.clock.now()));
  for (let i = 0; i < 3; i++) await s.tick(s.settings.journal.reconcileMs);
  await s.tick(judged(s.settings));
  const stats = s.side.journalAlerts!.stats();
  console.error(
    "DBG",
    JSON.stringify(s.side.status.snapshot().agents.map((a) => a.label)),
    JSON.stringify(
      (s.w.logger as any).entries ?? (s.w.logger as any).lines ?? Object.keys(s.w.logger),
    ).slice(0, 3000),
  );
  const alerts = s.w.notifier.alerts.filter((a) => /does not announce/.test(a.text));
  return { child, signal, stats, alerts };
}

test("owner side: a child that overflows its queue and closes at once alerts nothing", async (t) => {
  const r = await dropRun(t, "overflow-close");
  assert.equal(r.signal, null);
  const { written, dropped } = r.child.stats;
  assert.ok(dropped > 0, `the child dropped notices: ${JSON.stringify(r.child.stats)}`);
  assert.equal(written + dropped, r.child.mailboxes.length, "every write was announced or dropped");
  assert.equal(r.stats.unannounced, 0, JSON.stringify(r.stats));
  assert.deepEqual(r.alerts, []);
});

test("owner side: a child whose journal fails and closes at once alerts nothing", async (t) => {
  const r = await dropRun(t, "failing-close");
  assert.equal(r.signal, null);
  const { written, dropped } = r.child.stats;
  assert.equal(written, 1, "only the first write reached the journal");
  assert.equal(dropped, r.child.mailboxes.length - 1, JSON.stringify(r.child.stats));
  assert.equal(r.stats.unannounced, 0, JSON.stringify(r.stats));
  assert.deepEqual(r.alerts, []);
});

test("owner side: a child of this host killed with notices still queued is proven dead by its lock", async (t) => {
  const r = await dropRun(t, "kill");
  assert.equal(r.signal, "SIGKILL");
  assert.equal(r.child.stats.written, 1, "the burst was still queued at the kill");
  const lost = r.child.mailboxes.length - 1;
  assert.deepEqual(
    { unannounced: r.stats.unannounced, unattributed: r.stats.unattributed },
    { unannounced: 0, unattributed: lost },
    "#291: the series lock proves the writer dead",
  );
  assert.deepEqual(r.alerts, []);
});

test("owner side: a child of another host killed with notices still queued: those changes are unannounced (the residual, #315)", async (t) => {
  const r = await dropRun(t, "kill", "host-b");
  assert.equal(r.signal, "SIGKILL");
  assert.equal(r.child.stats.written, 1, "the burst was still queued at the kill");
  const lost = r.child.mailboxes.length - 1;
  assert.equal(r.stats.unannounced, lost, JSON.stringify(r.stats));
  assert.equal(r.alerts.length, 1, "one alert for the episode");
});

// Agreement with several real writer processes at once (#274, ported from the shadow's tests by
// #320): writers of this build on one data root, on overlapping and disjoint mailboxes and on two
// host identifiers, with appends and marks contending for a mailbox's locks across processes. Every
// change reaches the owner as a notice of its mailbox, of a kind that explains it, at the follower
// poll after the write (not by a reconcile scan), and the reconcile scans that follow find nothing
// unannounced. The control is an older build's write at the end: the same scans do count it.
const AGREEMENT_CHILD = new URL("./support/journal-agreement-child.fixture.ts", import.meta.url)
  .pathname;

interface AgreementOp {
  op: "state" | "append" | "processed";
  label: string;
  n: number;
}
const op =
  (kind: AgreementOp["op"]) =>
  (label: string, n: number): AgreementOp => ({ op: kind, label, n });
const opState = op("state");
const opAppend = op("append");
const opProcessed = op("processed");
/** The notice kind that announces each op. */
const NOTICE_OF: Record<AgreementOp["op"], string> = {
  state: "state",
  append: "record",
  processed: "processed",
};

function agreementWriter(
  t: test.TestContext,
  s: Awaited<ReturnType<typeof ownerSide>>,
  hostId: string,
) {
  const job = {
    dataRoot: s.w.dir,
    scopeId: s.w.identity.scopeId,
    ownerSessionId: s.w.identity.sessionId,
  };
  const child = spawn(process.execPath, [AGREEMENT_CHILD, JSON.stringify(job)], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PELEGATE_HOST_ID: hostId },
  });
  t.after(() => child.kill("SIGKILL"));
  let buffered = "";
  let stderr = "";
  const waiting: ((line: string) => void)[] = [];
  const failed: ((error: Error) => void)[] = [];
  child.stderr.on("data", (d: Buffer) => (stderr += String(d)));
  child.stdout.on("data", (d: Buffer) => {
    buffered += String(d);
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      failed.shift();
      waiting.shift()?.(line);
    }
  });
  child.once("exit", (code) => {
    for (const fail of failed.splice(0))
      fail(new Error(`writer exited (${code}) before replying: ${stderr}`));
  });
  return {
    write(ops: AgreementOp[]) {
      return new Promise<{ stats: { written: number; dropped: number } }>((resolve, reject) => {
        waiting.push((line) => resolve(JSON.parse(line) as never));
        failed.push(reject);
        child.stdin.write(`${JSON.stringify({ cmd: "write", flush: true, ops })}\n`);
      });
    },
  };
}

async function agreementRun(
  t: test.TestContext,
  hosts: string[],
  rounds: number,
  opsOf: (round: number, i: number) => AgreementOp[],
) {
  const s = await ownerSide(t, {}, { startTime: Date.now() - OWNER_HEAD_START_MS });
  const heard = new Map<string, string[]>();
  const off = s.journal.follower.subscribe((batch) => {
    for (const c of batch.changed)
      heard.set(c.mailbox, [...(heard.get(c.mailbox) ?? []), ...c.kinds]);
  });
  t.after(off);
  const writers = hosts.map((h) => agreementWriter(t, s, h));
  const scope = s.w.identity.scopeId;
  for (let round = 0; round < rounds; round++) {
    const ops = writers.map((_, i) => opsOf(round, i));
    const replies = await Promise.all(writers.map((w, i) => w.write(ops[i]!)));
    for (const r of replies) assert.equal(r.stats.dropped, 0, JSON.stringify(r));
    heard.clear();
    await s.tick(); // one follower poll
    for (const o of ops.flat()) {
      const mailbox = basename(s.w.store.locate(scope, o.label));
      const kinds = heard.get(mailbox) ?? [];
      assert.ok(
        kinds.some((k) => k.split(":")[0] === NOTICE_OF[o.op]),
        `round ${round}: ${o.op} on ${o.label} announced at the next poll: ${JSON.stringify(kinds)}`,
      );
    }
    await s.tick(s.settings.journal.reconcileMs); // at least one reconcile scan per round
  }
  await s.tick(judged(s.settings));
  assert.ok(s.w.clock.now() < Date.now(), "the owner is still behind the real time");
  const stats = s.side.journalAlerts!.stats();
  assert.deepEqual(
    { unannounced: stats.unannounced, unattributed: stats.unattributed },
    { unannounced: 0, unattributed: 0 },
    JSON.stringify(stats),
  );
  assert.deepEqual(s.w.notifier.alerts, []);
  // Control: the same scans count a write no notice announced.
  s.older.writeState(s.w.store.locate(scope, "older-build"), {
    ...s.agent.state,
    label: "older-build",
    lifecycle: "exited",
    updatedAt: s.w.clock.now(),
  });
  await s.tick(s.settings.journal.reconcileMs);
  await s.tick(judged(s.settings));
  assert.equal(s.side.journalAlerts!.stats().unannounced, 1, "control: an older build's write");
}

test("owner side: several writer processes at once on overlapping and disjoint mailboxes: every change is announced", async (t) => {
  // Each writer has a mailbox of its own and shares two with the others; appends and marks to a
  // shared mailbox contend for its sequence lock across processes.
  await agreementRun(t, ["host-a", "host-a", "host-a"], 4, (round, i) => [
    opState(`own-${i}`, round),
    opAppend(`own-${i}`, round * 10 + i + 1),
    opAppend("shared-1", round * 10 + i + 1),
    opProcessed("shared-1", round * 10 + i + 1),
    opState(`shared-${(round + i) % 2}`, round),
  ]);
});

test("owner side: two host identifiers writing into one root: every change is announced", async (t) => {
  const hosts = ["host-a", "host-b"];
  await agreementRun(t, hosts, 3, (round, i) => [
    opState(`${hosts[i]}-${i}`, round),
    opAppend("both-hosts", round * 10 + i + 1),
    opState(`both-${round % 2}`, round),
  ]);
});
