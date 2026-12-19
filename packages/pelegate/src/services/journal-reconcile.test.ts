// The reconcile scan's scheduler (docs/design-mailbox-journal.md section 5.6, #278), over a fake store
// that counts scans and a follower stub that delivers what each test hands it. Each test names, in a
// comment, the mutation of the scheduler that makes it fail.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  JournalBatch,
  JournalFollower,
  JournalSubscriber,
  ReconcileReason,
} from "../ports/journal-follower.ts";
import type { ReconcileScan } from "../ports/journal-reconcile.ts";
import type { Logger } from "../ports/runtime.ts";
import type { MailboxStore } from "../ports/store.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { createReconcileScheduler, type ReconcileSchedulerDeps } from "./journal-reconcile.ts";

const SCOPE = "scope-own";
const settings = settingsWith();
const INTERVAL = settings.journal.reconcileMs;

class StubFollower implements JournalFollower {
  subscribers: JournalSubscriber[] = [];
  subscribe(subscriber: JournalSubscriber): () => void {
    this.subscribers.push(subscriber);
    return () => {
      this.subscribers = this.subscribers.filter((s) => s !== subscriber);
    };
  }
  poll(): void {}
  wakeOnChange(): () => void {
    return () => undefined;
  }
  scopeDigest(scopeId: string): string {
    return scopeId;
  }
  close(): void {}
  emit(batch: Partial<JournalBatch>): void {
    const full: JournalBatch = {
      at: 0,
      active: true,
      complete: true,
      changed: [],
      reconcile: [],
      series: { found: 0, created: 0, tornCompleted: 0 },
      ...batch,
    };
    for (const subscriber of this.subscribers) subscriber(full);
  }
}

const gap = (n: number): ReconcileReason => ({
  kind: "gap",
  series: `h/s${n}`,
  reason: "corrupt",
  segment: 1,
  offset: n,
});

function world(options: Partial<ReconcileSchedulerDeps> = {}) {
  const clock = new FakeClock(1_000_000);
  const follower = new StubFollower();
  const warnings: string[] = [];
  const errors: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (message: string) => void warnings.push(message),
    error: (message: string) => void errors.push(message),
  };
  const scopes: (string | undefined)[] = [];
  const store: Pick<MailboxStore, "scan"> = {
    scan(scopeId) {
      scopes.push(scopeId);
      return { entries: [], issues: [] };
    },
  };
  const scheduler = createReconcileScheduler({
    clock,
    logger,
    settings,
    store,
    scopeId: SCOPE,
    follower,
    ...options,
  });
  const scans: ReconcileScan[] = [];
  scheduler.subscribe((scan) => void scans.push(scan));
  return { clock, follower, scheduler, scans, scopes, warnings, errors };
}

/** Starts the scheduler and lets its start scan run. */
async function started(options: Partial<ReconcileSchedulerDeps> = {}) {
  const w = world(options);
  await w.scheduler.start();
  w.clock.advance(0);
  return w;
}

// -- each trigger runs exactly one scan ------------------------------------------------------

test("start runs exactly one scan of the session's scope", async () => {
  // Mutation: no request("start") in start() -> 0 scans.
  const w = world();
  await w.scheduler.start();
  assert.equal(w.scans.length, 0, "the scan runs right after start, off its call stack");
  w.clock.advance(0);
  assert.deepEqual(
    w.scans.map((s) => s.triggers),
    [["start"]],
  );
  assert.deepEqual(w.scopes, [SCOPE]);
  w.clock.advance(INTERVAL - 1);
  assert.equal(w.scans.length, 1, "nothing more until the interval");
  await w.scheduler.stop();
});

test("each journal.reconcileMs runs exactly one scan", async () => {
  // Mutation: no interval timer re-armed in #run -> no interval scan.
  const w = await started();
  w.clock.advance(INTERVAL - 1);
  assert.equal(w.scans.length, 1);
  w.clock.advance(1);
  assert.deepEqual(
    w.scans.map((s) => s.triggers),
    [["start"], ["interval"]],
  );
  w.clock.advance(INTERVAL);
  w.clock.advance(INTERVAL);
  assert.equal(w.scans.length, 4, "one per interval, no more");
  assert.ok(w.scans.slice(1).every((s) => s.triggers.join() === "interval"));
  await w.scheduler.stop();
});

test("a batch with reconcile reasons runs exactly one scan, right after, carrying them", async () => {
  // Mutation: #hear ignoring batch.reconcile -> no scan.
  const w = await started();
  w.clock.advance(1000);
  w.follower.emit({ reconcile: [gap(1), gap(2), { kind: "vanished", series: "h/s3" }] });
  w.clock.advance(0);
  assert.equal(w.scans.length, 2);
  assert.deepEqual(w.scans[1]!.triggers, ["reason"]);
  assert.deepEqual(
    w.scans[1]!.reasons.map((r) => r.kind),
    ["gap", "gap", "vanished"],
  );
  assert.equal(w.scans[1]!.at, w.clock.now());
  await w.scheduler.stop();
});

test("every kind of reconcile reason the follower reports triggers a scan", async () => {
  // Mutation: filtering reasons by kind (e.g. only gaps) -> a kind with no scan.
  const reasons: ReconcileReason[] = [
    gap(1),
    { kind: "epoch", previous: "a".repeat(32), epoch: "b".repeat(32) },
    { kind: "vanished", series: "h/s" },
    { kind: "drops", series: "h/s" },
    { kind: "unreadable-notice", series: "h/s" },
  ];
  for (const reason of reasons) {
    const w = await started();
    w.follower.emit({ reconcile: [reason] });
    w.clock.advance(0);
    assert.equal(w.scans.length, 2, reason.kind);
    await w.scheduler.stop();
  }
});

test("a batch without reasons runs no scan", async () => {
  // Mutation: requesting a scan on every batch -> 2 scans.
  const w = await started();
  w.follower.emit({
    changed: [
      {
        mailbox: "a".repeat(32),
        notices: 1,
        kinds: ["state"],
        gapsUs: [],
        scopes: [],
        unscoped: true,
      },
    ],
  });
  w.clock.advance(0);
  assert.equal(w.scans.length, 1);
  await w.scheduler.stop();
});

test("a follower poll that completes after one that failed part-way runs exactly one recovery scan", async () => {
  // Mutation: not setting #journalFailed on an incomplete batch -> no recovery scan; not clearing it
  // after recovery -> a second scan on the next complete batch.
  const w = await started();
  w.follower.emit({ complete: false });
  w.clock.advance(0);
  assert.equal(w.scans.length, 1, "the failure itself runs nothing: what it read is delivered");
  w.follower.emit({ complete: false });
  w.follower.emit({});
  w.clock.advance(0);
  assert.deepEqual(
    w.scans.map((s) => s.triggers),
    [["start"], ["recovery"]],
  );
  w.follower.emit({});
  w.clock.advance(0);
  assert.equal(w.scans.length, 2, "a healthy poll after recovery runs nothing");
  await w.scheduler.stop();
});

test("a journal followed again after it went inactive runs one recovery scan; one never followed does not", async () => {
  // Mutation: treating every inactive batch as a failure -> a scan when the journal first appears.
  const w = await started();
  w.follower.emit({ active: false });
  w.follower.emit({});
  w.clock.advance(0);
  assert.equal(w.scans.length, 1, "a journal that appears for the first time is read from byte 0");
  w.follower.emit({ active: false });
  w.clock.advance(0);
  assert.equal(w.scans.length, 1);
  w.follower.emit({});
  w.clock.advance(0);
  assert.deepEqual(w.scans[1]?.triggers, ["recovery"]);
  assert.equal(w.scans.length, 2);
  await w.scheduler.stop();
});

test("notices this process's journal writer dropped since the last scan run exactly one recovery scan", async () => {
  // Mutation: #checkWriter comparing with 0 instead of the count at the last scan -> a scan on every
  // batch once anything was dropped; never comparing -> no scan.
  let dropped = 3; // dropped before start: the start scan covers them
  const w = await started({ writerDropped: () => dropped });
  w.follower.emit({});
  w.clock.advance(0);
  assert.equal(w.scans.length, 1, "nothing dropped since the start scan");
  dropped = 5; // a full queue, or a failing writer
  w.follower.emit({});
  w.follower.emit({});
  w.clock.advance(0);
  assert.deepEqual(
    w.scans.map((s) => s.triggers),
    [["start"], ["recovery"]],
  );
  w.follower.emit({});
  w.clock.advance(0);
  assert.equal(w.scans.length, 2, "no new drop since that scan: nothing");
  await w.scheduler.stop();
});

test("drops with no batch to tell of them are named by the next interval scan, once", async () => {
  // Mutation: no drop check in #run -> the interval scan does not name the recovery.
  let dropped = 0;
  const w = await started({ writerDropped: () => dropped });
  dropped = 1;
  w.clock.advance(INTERVAL);
  assert.deepEqual(
    w.scans.map((s) => s.triggers),
    [["start"], ["interval", "recovery"]],
  );
  w.follower.emit({});
  w.clock.advance(0);
  assert.equal(w.scans.length, 2, "the drop is not reported twice");
  await w.scheduler.stop();
});

test("the first active batch that baselined existing series runs a scan after it (section 7.1)", async () => {
  // Mutation: no baseline request in #hear -> a record announced between the start scan and the
  // follower's baseline waits for the interval.
  const w = await started();
  w.clock.advance(50);
  // The first follower poll: 4 series found, 1 of them new (read from byte 0), 3 resumed at their end.
  w.follower.emit({ series: { found: 4, created: 1, tornCompleted: 0 } });
  w.clock.advance(0);
  assert.deepEqual(
    w.scans.map((s) => s.triggers),
    [["start"], ["baseline"]],
  );
  w.follower.emit({ series: { found: 2, created: 0, tornCompleted: 0 } });
  w.clock.advance(0);
  assert.equal(w.scans.length, 2, "only the first active batch is the baseline");
  await w.scheduler.stop();
});

test("a baseline in the same turn as start joins the start scan; one with no existing series runs none", async () => {
  // Mutation: requesting on every first active batch -> a scan for a journal with no series yet.
  const w = world();
  await w.scheduler.start();
  w.follower.emit({ series: { found: 2, created: 0, tornCompleted: 0 } });
  w.clock.advance(0);
  assert.deepEqual(
    w.scans.map((s) => s.triggers),
    [["start", "baseline"]],
  );
  await w.scheduler.stop();
  const fresh = await started();
  fresh.follower.emit({ active: false });
  fresh.follower.emit({ series: { found: 2, created: 2, tornCompleted: 0 } });
  fresh.clock.advance(0);
  assert.equal(fresh.scans.length, 1, "every series read from byte 0: nothing was skipped");
  await fresh.scheduler.stop();
});

// -- coalescing --------------------------------------------------------------------------------

test("triggers that fire together run one scan naming each of them", async () => {
  // Mutation: running the scan synchronously in request() -> one scan per trigger.
  const w = world();
  await w.scheduler.start();
  w.follower.emit({ reconcile: [gap(1)] });
  w.follower.emit({ reconcile: [gap(2)], complete: false });
  w.follower.emit({ reconcile: [gap(3)] });
  w.clock.advance(0);
  assert.equal(w.scans.length, 1);
  assert.deepEqual(w.scans[0]!.triggers, ["start", "reason", "recovery"]);
  assert.deepEqual(
    w.scans[0]!.reasons.map((r) => (r.kind === "gap" ? r.offset : -1)),
    [1, 2, 3],
  );
  await w.scheduler.stop();
});

test("a reason that arrives as the interval falls due joins the interval scan", async () => {
  // Mutation: an interval timer that scans directly instead of requesting -> 2 scans.
  const w = await started();
  // Scheduled after the interval timer with the same due time, so it fires right after it and
  // before the pending scan runs.
  w.clock.setTimeout(() => w.follower.emit({ reconcile: [gap(1)] }), INTERVAL);
  w.clock.advance(INTERVAL);
  assert.deepEqual(
    w.scans.map((s) => s.triggers),
    [["start"], ["interval", "reason"]],
  );
  assert.equal(w.scans[1]!.reasons.length, 1);
  await w.scheduler.stop();
});

test("a scan's interval restarts at every scan, so no two scans are further apart than journal.reconcileMs", async () => {
  // Mutation: a fixed setInterval -> a scan INTERVAL after start although a reason scan ran between.
  const w = await started();
  w.clock.advance(INTERVAL / 2);
  w.follower.emit({ reconcile: [gap(1)] });
  w.clock.advance(0);
  const reasonAt = w.clock.now();
  w.clock.advance(INTERVAL);
  assert.deepEqual(
    w.scans.map((s) => s.at - reasonAt),
    [-INTERVAL / 2, 0, INTERVAL],
  );
  await w.scheduler.stop();
});

test("a trigger raised while a scan runs asks for exactly one more scan after it", async () => {
  // Mutation: clearing the pending triggers after the subscribers ran -> the reason is lost.
  const w = await started();
  let raised = false;
  w.scheduler.subscribe(() => {
    if (raised) return;
    raised = true;
    w.follower.emit({ reconcile: [gap(9)] });
  });
  w.clock.advance(INTERVAL);
  assert.deepEqual(
    w.scans.map((s) => s.triggers),
    [["start"], ["interval"], ["reason"]],
  );
  w.clock.advance(0);
  assert.equal(w.scans.length, 3);
  await w.scheduler.stop();
});

// -- edges ---------------------------------------------------------------------------------------

test("with no subscriber nothing is scanned", async () => {
  // Mutation: no subscriber check -> the store is scanned.
  const w = world();
  const scopes: (string | undefined)[] = [];
  const bare = createReconcileScheduler({
    clock: w.clock,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    settings,
    store: { scan: (s) => (scopes.push(s), { entries: [], issues: [] }) },
    scopeId: SCOPE,
    follower: w.follower,
  });
  await bare.start();
  w.follower.emit({ reconcile: [gap(1)] });
  w.clock.advance(INTERVAL * 2);
  assert.deepEqual(scopes, []);
  await bare.stop();
});

test("a failing scan is logged once and the next interval retries; a throwing subscriber spares the others", async () => {
  // Mutation: rethrowing from the scan's catch -> the guard logs each failure as an error.
  let fail = true;
  const w = world({
    store: {
      scan: () => {
        if (fail) throw new Error("EIO");
        return { entries: [], issues: [] };
      },
    },
  });
  const seen: string[] = [];
  w.scheduler.subscribe(() => {
    throw new Error("subscriber broke");
  });
  w.scheduler.subscribe((scan) => void seen.push(scan.triggers.join()));
  await w.scheduler.start();
  w.clock.advance(0);
  w.clock.advance(INTERVAL);
  assert.equal(w.warnings.filter((m) => m.includes("EIO")).length, 1, w.warnings.join("\n"));
  assert.deepEqual(w.errors, [], "the failure stays inside the scheduler");
  fail = false;
  w.clock.advance(INTERVAL);
  assert.deepEqual(seen, ["interval"]);
  assert.equal(w.scans.length, 1, "the first subscriber also received it");
  assert.equal(w.warnings.filter((m) => m.includes("subscriber broke")).length, 1);
  await w.scheduler.stop();
});

test("after stop nothing runs, and a batch or a request does nothing", async () => {
  // Mutation: stop() not disposing the guard -> the follower subscription is kept.
  const w = await started();
  await w.scheduler.stop();
  w.follower.emit({ reconcile: [gap(1)] });
  w.scheduler.request("reason");
  w.clock.advance(INTERVAL * 3);
  assert.equal(w.scans.length, 1);
  assert.equal(w.follower.subscribers.length, 0, "the follower subscription is released");
});

test("request before start does nothing; the start scan is the first", async () => {
  // Mutation: request() queueing triggers before start -> the start scan carries them.
  const w = world();
  w.scheduler.request("reason", [gap(1)]);
  w.clock.advance(INTERVAL);
  assert.equal(w.scans.length, 0);
  await w.scheduler.start();
  w.clock.advance(0);
  assert.deepEqual(w.scans[0]?.triggers, ["start"]);
  assert.deepEqual(w.scans[0]?.reasons, []);
  await w.scheduler.stop();
});
