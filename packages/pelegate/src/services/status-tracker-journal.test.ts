// The status tracker driven by the change journal (#280): the follower's changed mailboxes name
// what to re-read, and each reconcile scan is the tracker's full read (#365). The follower and the
// reconcile scheduler are stubs that serve the shapes of their ports, so these tests drive the
// tracker's discovery directly; the real follower and scheduler have their own tests, and the
// tests of a reason batch run the real scheduler over the stub follower.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { scopeDigest } from "../journal/notice.ts";
import type {
  ChangedMailbox,
  JournalBatch,
  JournalFollower,
  JournalSubscriber,
  ReconcileReason,
} from "../ports/journal-follower.ts";
import type { ReconcileScheduler, ReconcileSubscriber } from "../ports/journal-reconcile.ts";
import type { AgentState } from "../ports/records.ts";
import type { MailboxEntry } from "../ports/store.ts";
import { serviceWorld } from "../../test/support/service-harness.ts";
import { FakeSessions, launchAgent, settle } from "../../test/support/status-world.ts";
import { request, settingsWith } from "../../test/support/store-fixtures.ts";
import type { UsageTotals } from "../ports/records.ts";
import { createReconcileScheduler } from "./journal-reconcile.ts";
import { StatusTrackerService } from "./status-tracker.ts";

/** A follower that delivers what the test hands it, as the process's follower delivers a poll. */
function stubFollower() {
  const subscribers = new Set<JournalSubscriber>();
  const follower: JournalFollower = {
    subscribe(subscriber) {
      subscribers.add(subscriber);
      return () => subscribers.delete(subscriber);
    },
    poll() {},
    wakeOnChange: () => () => undefined,
    scopeDigest,
    close() {},
  };
  const deliver = (batch: JournalBatch) => {
    for (const subscriber of subscribers) subscriber(batch);
  };
  return { follower, deliver, subscribers };
}

/**
 * A scheduler whose scans the test runs. A scan serves what the port promises, every mailbox of the
 * session's scope read fresh (`entries()`, through the store's own scan, which no spy set up after
 * `setup` counts), or the entries the test hands it (taken earlier, or altered). The arrays are
 * frozen, as the real scheduler freezes them.
 */
function stubScheduler(w: ReturnType<typeof serviceWorld>) {
  const subscribers = new Set<ReconcileSubscriber>();
  const reconcile: ReconcileScheduler = {
    subscribe(subscriber) {
      subscribers.add(subscriber);
      return () => subscribers.delete(subscriber);
    },
    request() {},
    start: async () => undefined,
    stop: async () => undefined,
  };
  const realScan = w.store.scan.bind(w.store);
  const entries = (): readonly MailboxEntry[] => realScan(w.identity.scopeId).entries;
  const scan = (at: number, served: readonly MailboxEntry[] = entries()) => {
    const delivered = Object.freeze({
      at,
      triggers: Object.freeze(["interval" as const]),
      reasons: Object.freeze([]),
      entries: Object.freeze([...served]),
      issues: Object.freeze([]),
    });
    for (const subscriber of subscribers) subscriber(delivered);
  };
  return { reconcile, scan, entries, subscribers };
}

/** One mailbox a batch names: by path alone (one notice with no scope digest), or with digests. */
type Named = string | { mailbox: string; scopes: string[]; unscoped?: boolean };

/**
 * A batch as the follower builds it: notices name a mailbox by its directory name. A `{ mailbox,
 * scopes }` entry is one notice per scope id, carrying its digest, plus one with none when
 * `unscoped`.
 */
function batch(
  mailboxes: readonly Named[],
  reconcile: readonly ReconcileReason[] = [],
): JournalBatch {
  return {
    at: 0,
    active: true,
    complete: true,
    changed: mailboxes.map((m): ChangedMailbox => {
      const { mailbox, scopes, unscoped } =
        typeof m === "string" ? { mailbox: m, scopes: [], unscoped: true } : m;
      const notices = scopes.length + (unscoped ? 1 : 0);
      return {
        mailbox: basename(mailbox),
        notices,
        kinds: Array.from({ length: notices }, () => "state"),
        scopes: scopes.map(scopeDigest),
        unscoped: unscoped === true,
      };
    }),
    reconcile,
    series: { found: 0, created: 0, tornCompleted: 0 },
  };
}

function setup(t: test.TestContext) {
  const w = serviceWorld({ settings: settingsWith() });
  t.after(w.cleanup);
  const follower = stubFollower();
  const scheduler = stubScheduler(w);
  const watch = t.mock.method(w.store, "watch", () => () => {});
  const tracker = new StatusTrackerService({
    ...w.deps,
    hc: w.hc,
    store: w.store,
    sessions: new FakeSessions(),
    notifier: w.notifier,
    journal: { follower: follower.follower, reconcile: scheduler.reconcile },
  });
  t.after(() => tracker.stop());
  return { w, tracker, follower, scheduler, watch };
}

/** Three own agents: a finished one, an idle one and a busy one. */
async function fleet(w: ReturnType<typeof setup>["w"]) {
  const done = await launchAgent(w, { label: "done", lifecycle: "settled", withRequest: false });
  const idle = await launchAgent(w, { label: "idle" });
  const busy = await launchAgent(w, { label: "busy", state: { contextPercent: 5 } });
  return { done, idle, busy };
}

/** Per-mailbox read counters: record listings and the finished agent's content check. */
function readSpies(t: test.TestContext, w: ReturnType<typeof setup>["w"]) {
  const names = t.mock.method(w.store, "recordNames");
  const signatures = t.mock.method(w.store, "contentSignatures");
  return {
    listed: (mailbox: string): number =>
      names.mock.calls.filter((c) => c.arguments[0] === mailbox).length,
    // A batched check (#355) counts for each mailbox it names.
    checked: (mailbox: string): number =>
      signatures.mock.calls.filter((c) => c.arguments[0].includes(mailbox)).length,
  };
}

const reloaded = (w: ReturnType<typeof setup>["w"]) =>
  w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);

test("status journal (#280): the tracker hears the follower and the scheduler, opens no store watch, and lets go at stop", async (t) => {
  const { tracker, follower, scheduler, watch } = setup(t);
  await tracker.start();
  await settle();
  assert.equal(watch.mock.callCount(), 0, "no store watch");
  assert.equal(follower.subscribers.size, 1);
  assert.equal(scheduler.subscribers.size, 1);
  await tracker.stop();
  assert.equal(follower.subscribers.size, 0, "stop unsubscribes from the follower");
  assert.equal(scheduler.subscribers.size, 0, "and from the scheduler");
});

test("status journal (#280): a mailbox the follower names is the only one re-read", async (t) => {
  const { w, tracker, follower } = setup(t);
  const { done, idle, busy } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const { listed, checked } = readSpies(t, w);
  const scans = t.mock.method(w.store, "scan");
  w.clock.advance(1);
  w.store.writeState(busy.mailbox, { ...busy.state, contextPercent: 30, updatedAt: w.clock.now() });
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  const busyRow = tracker.snapshot().agents.find((row) => row.label === "busy");
  assert.equal(busyRow?.contextPercent, 30, "the named change shows");
  assert.equal(scans.mock.callCount(), 0, "a named reload lists nothing (#211)");
  assert.ok(listed(busy.mailbox) > 0, "the named mailbox is read");
  assert.equal(listed(idle.mailbox), 0, "an unnamed, unchanged agent is not read");
  assert.equal(listed(done.mailbox) + checked(done.mailbox), 0, "nor is a finished one checked");
  // A mailbox whose state did not change is read when, and only because, the follower names it:
  // a record with no state write (a child's message) changes nothing the state shows.
  follower.deliver(batch([idle.mailbox]));
  await reloaded(w);
  assert.ok(listed(idle.mailbox) > 0, "a named mailbox is read even with its state unchanged");
  assert.equal(listed(done.mailbox) + checked(done.mailbox), 0);
});

// Mutation tried (#343): `#onBatch` without the `mayConcernScope` check. Fails: the foreign batch
// reloads.
test("status journal (#343): a mailbox named only with another scope's digest causes no reload", async (t) => {
  const { w, tracker, follower } = setup(t);
  const { busy } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const scans = t.mock.method(w.store, "scan");
  const states = t.mock.method(w.store, "readState");
  const { listed } = readSpies(t, w);
  const elsewhere = w.store.locate("another-scope", "worker");
  follower.deliver(
    batch([
      { mailbox: elsewhere, scopes: ["another-scope"] },
      { mailbox: busy.mailbox, scopes: ["a-third-scope"] },
    ]),
  );
  await reloaded(w);
  assert.equal(
    scans.mock.callCount() + states.mock.callCount(),
    0,
    "no reload for foreign notices",
  );
  assert.equal(listed(busy.mailbox), 0);
  // Positive control: the same batch with our mailbox named with our digest reloads once.
  follower.deliver(
    batch([
      { mailbox: elsewhere, scopes: ["another-scope"] },
      { mailbox: busy.mailbox, scopes: [w.identity.scopeId] },
    ]),
  );
  await reloaded(w);
  assert.deepEqual(
    states.mock.calls.map((c) => c.arguments[0]),
    [busy.mailbox],
    "one reload, of our mailbox alone",
  );
  assert.ok(listed(busy.mailbox) > 0);
});

// Mutations tried (#343): a filter that ignores `unscoped` fails the no-digest cases; one that
// needs every digest to be ours fails the last case.
test("status journal (#343): our digest, no digest, or ours beside a foreign one each reload", async (t) => {
  const { w, tracker, follower } = setup(t);
  const { idle } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const states = t.mock.method(w.store, "readState");
  const { listed } = readSpies(t, w);
  const own = w.identity.scopeId;
  const cases: { name: string; named: Named }[] = [
    { name: "our digest", named: { mailbox: idle.mailbox, scopes: [own] } },
    { name: "no digest", named: { mailbox: idle.mailbox, scopes: [], unscoped: true } },
    { name: "foreign and none", named: { mailbox: idle.mailbox, scopes: ["x"], unscoped: true } },
    { name: "foreign and ours", named: { mailbox: idle.mailbox, scopes: ["x", own] } },
  ];
  for (const [i, { name, named }] of cases.entries()) {
    const before = listed(idle.mailbox);
    follower.deliver(batch([named]));
    await reloaded(w);
    assert.equal(states.mock.callCount(), i + 1, `${name}: one reload`);
    assert.ok(listed(idle.mailbox) > before, `${name}: the mailbox is read`);
  }
});

const gap: ReconcileReason = {
  kind: "gap",
  series: "host-a/series-1",
  reason: "crc",
  segment: 0,
  offset: 0,
};

/** The tracker over the stub follower and the real reconcile scheduler, started as a root starts it. */
async function withRealScheduler(t: test.TestContext) {
  const w = serviceWorld({ settings: settingsWith() });
  t.after(w.cleanup);
  const follower = stubFollower();
  const reconcile = createReconcileScheduler({
    clock: w.clock,
    logger: w.logger,
    settings: w.settings,
    store: w.store,
    scopeId: w.identity.scopeId,
    follower: follower.follower,
  });
  const tracker = new StatusTrackerService({
    ...w.deps,
    hc: w.hc,
    store: w.store,
    sessions: new FakeSessions(),
    notifier: w.notifier,
    journal: { follower: follower.follower, reconcile },
  });
  t.after(() => tracker.stop());
  t.after(() => reconcile.stop());
  const agents = await fleet(w);
  await tracker.start();
  await reconcile.start();
  w.clock.advance(0); // the start scan
  await settle();
  await reloaded(w);
  return { w, tracker, follower, ...agents };
}

// Mutation tried (#365): `#onBatch` asking for a full read on reconcile reasons again
// (`noteMailboxChange()`). Fails: two listings, the tracker's cached one beside the scan.
test("status journal (#365): a batch with a reconcile reason costs one listing, the scheduler's scan, and reads every mailbox", async (t) => {
  const { w, follower, done, idle, busy } = await withRealScheduler(t);
  const { listed, checked } = readSpies(t, w);
  const scans = t.mock.method(w.store, "scan");
  follower.deliver(batch([busy.mailbox], [gap]));
  await reloaded(w);
  assert.equal(scans.mock.callCount(), 1, "one listing");
  assert.notEqual(scans.mock.calls[0]?.arguments[1]?.cached, true, "the scan's fresh one");
  assert.ok(listed(idle.mailbox) > 0, "an unnamed agent is read");
  assert.ok(checked(done.mailbox) > 0, "and a finished one is checked");
  // Negative control: the same batch without the reason lists nothing and reads the named one.
  const before = listed(idle.mailbox);
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(scans.mock.callCount(), 1);
  assert.equal(listed(idle.mailbox), before);
});

test("status journal (#365): a reconcile reason alone causes no listing of the tracker's own", async (t) => {
  const { w, tracker, follower } = setup(t);
  const { busy } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const scans = t.mock.method(w.store, "scan");
  // The stub scheduler runs no scan: what the reason asks for is the scheduler's to do.
  follower.deliver(batch([busy.mailbox], [gap]));
  await reloaded(w);
  assert.equal(scans.mock.callCount(), 0);
});

test("status journal (#280): a reconcile scan finds a record whose notice was lost", async (t) => {
  const { w, tracker, follower, scheduler } = setup(t);
  const { idle, busy } = await fleet(w);
  w.hc.setStatus(idle.term!.address, { state: "working" });
  await tracker.start();
  await settle();
  await reloaded(w);
  const row = () => tracker.snapshot().agents.find((r) => r.label === "idle")?.state;
  assert.equal(row(), "working");
  // The owner's steer lands, but its notice never reaches the follower (a dropped notice): the
  // state is unchanged and other mailboxes keep being named.
  await w.store.append(idle.mailbox, "steer", {
    ...request(9),
    runId: idle.runId,
    kind: "steer",
    requestId: idle.requestId!,
    text: "change course",
  });
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(row(), "working", "negative control: no name, no reason, so no read");
  scheduler.scan(w.clock.now());
  await reloaded(w);
  assert.equal(row(), "settling", "the reconcile scan's full read shows the waiting steer");
});

// -- the scope index (#211) ---------------------------------------------------------------------

/** Spies on the scope listing and on each state read; `stateReads()` lists the mailboxes read. */
function readCounters(t: test.TestContext, w: ReturnType<typeof setup>["w"]) {
  const scans = t.mock.method(w.store, "scan");
  const states = t.mock.method(w.store, "readState");
  return {
    scans: () => scans.mock.callCount(),
    stateReads: () => states.mock.calls.map((c) => c.arguments[0]),
    reset() {
      scans.mock.resetCalls();
      states.mock.resetCalls();
    },
  };
}

const usage = (n: number): UsageTotals => ({
  input: n,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
});

const rowOf = (tracker: StatusTrackerService, label: string) =>
  tracker.snapshot().agents.find((row) => row.label === label);

// Mutation tried: `#load` ignoring `targeted` (always the full read). Fails: the named reload scans.
test("status index (#211): a named reload lists nothing and reads only the named states; every full read lists the scope", async (t) => {
  const { w, tracker, follower } = setup(t);
  const { idle, busy } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const reads = readCounters(t, w);
  w.clock.advance(1);
  w.store.writeState(busy.mailbox, { ...busy.state, contextPercent: 30, updatedAt: w.clock.now() });
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(rowOf(tracker, "busy")?.contextPercent, 30);
  assert.equal(reads.scans(), 0, "no listing");
  assert.deepEqual(reads.stateReads(), [busy.mailbox], "the named state alone");
  // Every full read of the tracker's own lists the scope. A reconcile scan's is the scan's listing,
  // and the periodic scan lists only as a backstop (#365); their own tests below cover both.
  const full: [string, () => Promise<void>][] = [
    ["an hc snapshot", async () => w.hc.injectMissed()],
    ["a settle", async () => w.hc.exit(idle.term!.address, { exit_code: 1 })],
  ];
  for (const [name, cause] of full) {
    reads.reset();
    await cause();
    await settle();
    await reloaded(w);
    assert.ok(reads.scans() > 0, `${name} lists the scope`);
  }
  assert.equal(tracker.status("idle")?.lifecycle, "exited", "the settle ran");
});

// Mutation tried: `#readNamed` skipping a mailbox absent from the index (updates only). Fails: the
// new child and the grandchild never show.
test("status index (#211): a new child and a new grandchild a notice names appear without a listing", async (t) => {
  const { w, tracker, follower } = setup(t);
  const lead = await launchAgent(w, { label: "lead", state: { usage: usage(1) } });
  w.hc.setStatus(lead.term!.address, { state: "idle" });
  await tracker.start();
  await settle();
  await reloaded(w);
  const reads = readCounters(t, w);
  // No terminal: an hc terminal of a new run triggers a full read of its own. Settled, so that a
  // child with no terminal is not settled as dead (which reads everything too).
  const fresh = await launchAgent(w, {
    label: "fresh",
    lifecycle: "settled",
    withRequest: false,
    withTerminal: false,
  });
  const sub = await launchAgent(w, {
    label: "sub",
    ownerSessionId: lead.state.piSessionId,
    withTerminal: false,
    state: { depth: 2, usage: usage(10) },
  });
  follower.deliver(batch([fresh.mailbox, sub.mailbox]));
  await reloaded(w);
  assert.equal(reads.scans(), 0, "no listing");
  assert.equal(tracker.status("fresh")?.lifecycle, "settled", "the new child is tracked");
  assert.equal(rowOf(tracker, "sub")?.parentLabel, "lead", "the grandchild shows under its parent");
  assert.equal(rowOf(tracker, "lead")?.state, "blocked", "its parent waits on it");
  assert.equal(rowOf(tracker, "lead")?.usage?.input, 11, "and counts its usage");
});

// Mutations tried: `#load` building `waiting` from the own entries only, not the whole index.
// Fails: the lead never waits. And `#load` indexing usage on a full read only (a named reload
// keeping the last full read's totals): fails the usage totals.
test("status index (#211): a named descendant's change updates its parent's waiting fact and the usage totals", async (t) => {
  const { w, tracker, follower } = setup(t);
  const lead = await launchAgent(w, { label: "lead", state: { usage: usage(1) } });
  w.hc.setStatus(lead.term!.address, { state: "idle" });
  const sub = await launchAgent(w, {
    label: "sub",
    ownerSessionId: lead.state.piSessionId,
    lifecycle: "settled",
    withRequest: false,
    withTerminal: false,
    state: { depth: 2, usage: usage(10) },
  });
  await tracker.start();
  await settle();
  await reloaded(w);
  assert.notEqual(
    rowOf(tracker, "lead")?.state,
    "blocked",
    "a settled grandchild keeps no one waiting",
  );
  const reads = readCounters(t, w);
  // The grandchild takes a new assignment and spends more.
  w.clock.advance(1);
  w.store.writeState(sub.mailbox, {
    ...sub.state,
    lifecycle: "running",
    usage: usage(100),
    updatedAt: w.clock.now(),
  });
  follower.deliver(batch([sub.mailbox]));
  await reloaded(w);
  assert.equal(reads.scans(), 0, "no listing");
  assert.equal(rowOf(tracker, "lead")?.state, "blocked", "the lead waits on it");
  assert.equal(tracker.status("lead")?.treeUsage?.input, 101, "the lead's tree usage");
  assert.equal(tracker.snapshot().usage?.input, 101, "the total below this session");
  // And back: settled again, named.
  w.clock.advance(1);
  w.store.writeState(sub.mailbox, { ...sub.state, usage: usage(200), updatedAt: w.clock.now() });
  follower.deliver(batch([sub.mailbox]));
  await reloaded(w);
  assert.notEqual(rowOf(tracker, "lead")?.state, "blocked");
  assert.equal(tracker.snapshot().usage?.input, 201);
  assert.equal(reads.scans(), 0);
});

// Mutations tried: `#readNamed` keeping the entry when the state is gone. Fails: the removed child
// stays. And keeping a state of another scope: fails the foreign mailbox's row.
test("status index (#211): a removed mailbox leaves when named or at the next full read, and another scope's stays out", async (t) => {
  const { w, tracker, follower, scheduler } = setup(t);
  const { idle, busy, done } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const reads = readCounters(t, w);
  w.store.remove(idle.mailbox);
  follower.deliver(batch([idle.mailbox]));
  await reloaded(w);
  assert.equal(tracker.status("idle"), undefined, "named, it leaves at once");
  assert.equal(reads.scans(), 0);
  w.store.remove(done.mailbox);
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(tracker.status("done")?.lifecycle, "settled", "unnamed, the index keeps it");
  scheduler.scan(w.clock.now());
  await reloaded(w);
  assert.equal(tracker.status("done"), undefined, "the full read drops it");
  // A notice with no digest may name a mailbox of another scope: it is read and left out.
  const foreign = await launchAgent(w, {
    label: "foreign",
    scopeId: "another-scope",
    withTerminal: false,
  });
  reads.reset();
  follower.deliver(batch([foreign.mailbox]));
  await reloaded(w);
  assert.deepEqual(reads.stateReads(), [foreign.mailbox], "read");
  assert.equal(tracker.status("foreign"), undefined, "and left out");
  assert.deepEqual(
    tracker.all().map((s) => s.label),
    ["busy"],
  );
});

// Mutation tried: `#readNamed` dropping the entry when the state read throws (no fall back to the
// full read). Fails: the row vanishes with no stale flag and no warning, and no scan runs.
test("status index (#211): a named state read that throws makes the reload a full read", async (t) => {
  const { w, tracker, follower } = setup(t);
  const { idle } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const readState = w.store.readState.bind(w.store);
  const failing = t.mock.method(
    w.store,
    "readState",
    (mailbox: string, options?: { cached?: boolean }) => {
      if (mailbox === idle.mailbox) throw new Error("EACCES: injected");
      return readState(mailbox, options);
    },
  );
  // A store-wide failure (the mailbox root unreadable): the scan throws as well.
  const scan = w.store.scan.bind(w.store);
  const scans = t.mock.method(w.store, "scan", () => {
    throw new Error("EACCES: injected, scandir");
  });
  const warns = () => w.logger.at("warn").filter((l) => /could not scan mailboxes/.test(l.message));
  follower.deliver(batch([idle.mailbox]));
  await reloaded(w);
  assert.equal(scans.mock.callCount(), 1, "the reload fell back to the full read");
  assert.equal(tracker.status("idle")?.lifecycle, "running", "the row keeps its last view");
  assert.equal(tracker.snapshot().stale, true, "flagged stale");
  assert.equal(warns().length, 1, "with the scan's warning");
  // One state unreadable while the scope lists (a file that no longer parses): the named read
  // throws, and the full read leaves it out, as it always has.
  failing.mock.restore();
  writeFileSync(join(idle.mailbox, "state.json"), "{ not json");
  scans.mock.mockImplementation((...args: Parameters<typeof scan>) => scan(...args));
  follower.deliver(batch([idle.mailbox]));
  await reloaded(w);
  assert.equal(scans.mock.callCount(), 2, "a full read again");
  assert.equal(tracker.status("idle"), undefined, "the full read leaves it out");
  assert.equal(tracker.status("busy")?.lifecycle, "running");
  // Readable again and named: the next named reload has it without a listing.
  w.clock.advance(1);
  w.store.writeState(idle.mailbox, { ...idle.state, updatedAt: w.clock.now() });
  follower.deliver(batch([idle.mailbox]));
  await reloaded(w);
  assert.equal(scans.mock.callCount(), 2, "a named read again");
  assert.equal(tracker.status("idle")?.lifecycle, "running");
});

// Mutation tried: `#readNamed` reading the named mailboxes only, not the in-flight views'. Fails:
// the state written with the acknowledgement does not show.
test("status index (#211): an agent whose view waits on the child's acknowledgement has its state read too", async (t) => {
  const { w, tracker, follower } = setup(t);
  const { idle, busy } = await fleet(w);
  w.hc.setStatus(idle.term!.address, { state: "working" });
  await tracker.start();
  await settle();
  await reloaded(w);
  const steer = { ...request(9), runId: idle.runId, kind: "steer" as const };
  await w.store.append(idle.mailbox, "steer", {
    ...steer,
    requestId: idle.requestId!,
    text: "change course",
  });
  follower.deliver(batch([idle.mailbox]));
  await reloaded(w);
  assert.equal(rowOf(tracker, "idle")?.state, "settling", "the steer waits for the child");
  const reads = readCounters(t, w);
  // The child acknowledges and writes its state; neither notice arrives.
  await w.store.markProcessed(idle.mailbox, "child", steer.id);
  w.clock.advance(1);
  w.store.writeState(idle.mailbox, { ...idle.state, contextPercent: 40, updatedAt: w.clock.now() });
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(reads.scans(), 0);
  assert.deepEqual(new Set(reads.stateReads()), new Set([busy.mailbox, idle.mailbox]));
  assert.equal(rowOf(tracker, "idle")?.state, "working", "the acknowledgement shows");
  assert.equal(rowOf(tracker, "idle")?.contextPercent, 40, "and so does the state");
});

// Mutation tried: `#readNamed` reading the in-flight views of own agents only, not descendants'.
// Fails: the grandchild's state written with its acknowledgement does not show.
test("status index (#211): a descendant whose view waits on an acknowledgement has its state read too", async (t) => {
  const { w, tracker, follower } = setup(t);
  const lead = await launchAgent(w, { label: "lead", state: { usage: usage(1) } });
  const sub = await launchAgent(w, {
    label: "sub",
    ownerSessionId: lead.state.piSessionId,
    withTerminal: false,
    state: { depth: 2, usage: usage(10) },
  });
  // The lead steers its child; the child has not acknowledged it yet.
  const steer = { ...request(9), runId: sub.runId, kind: "steer" as const };
  await w.store.append(sub.mailbox, "steer", {
    ...steer,
    requestId: sub.requestId!,
    text: "change course",
  });
  await tracker.start();
  await settle();
  await reloaded(w);
  assert.equal(tracker.status("lead")?.treeUsage?.input, 11);
  const reads = readCounters(t, w);
  await w.store.markProcessed(sub.mailbox, "child", steer.id);
  w.clock.advance(1);
  w.store.writeState(sub.mailbox, { ...sub.state, usage: usage(100), updatedAt: w.clock.now() });
  follower.deliver(batch([lead.mailbox]));
  await reloaded(w);
  assert.equal(reads.scans(), 0);
  assert.ok(reads.stateReads().includes(sub.mailbox), "the in-flight descendant's state is read");
  assert.equal(tracker.status("lead")?.treeUsage?.input, 101);
});

// Mutation tried: `#load` making a named reload targeted while the last scan failed. Fails: the
// named reload does not retry the scan.
test("status index (#211): while the scan fails, a named reload retries the full read", async (t) => {
  const { w, tracker, follower } = setup(t);
  const { busy } = await fleet(w);
  const failing = t.mock.method(w.store, "scan", () => {
    throw new Error("EACCES: injected");
  });
  await tracker.start();
  await settle();
  assert.equal(tracker.all().length, 0, "nothing listed");
  assert.equal(tracker.snapshot().stale, true);
  const before = failing.mock.callCount();
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(failing.mock.callCount(), before + 1, "the named reload scans again");
  failing.mock.restore();
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(tracker.all().length, 3, "the next one lists the whole scope");
});

// -- the reconcile scan is the full read (#365) --------------------------------------------------

const scope = (w: ReturnType<typeof setup>["w"]) => ({
  /** Calls of the tracker's own listing (cached), after the spy was set. */
  listings: (scans: { mock: { calls: { arguments: unknown[] }[] } }) =>
    scans.mock.calls.filter((c) => (c.arguments[1] as { cached?: boolean } | undefined)?.cached)
      .length,
  reconcileMs: w.settings.journal.reconcileMs,
  tickMs: w.settings.health.staleScanMs,
});

// Mutations tried: (a) the old subscriber, `noteMailboxChange()`. Fails: the tracker lists the scope
// again. (b) `#onReconcile` calling `#load()`, or the deferred pass listing the scope (`#readScope`
// in place of the index). Fails: one listing. (c) `#adoptScope` not replacing the index. Fails: the
// removed mailbox stays. (d) the deferred pass targeted (`#load(true)`). Fails: the unnamed agent's
// records are not read, so its waiting steer does not show. (e) the view pass run in the scan's
// turn again (`#load(false, true)` in `#onReconcile`). Fails: that turn reads records and
// signatures.
test("status journal (#365): a reconcile scan is the tracker's full read, with no listing or state read of its own", async (t) => {
  const { w, tracker, follower, scheduler } = setup(t);
  const { done, idle, busy } = await fleet(w);
  w.hc.setStatus(idle.term!.address, { state: "working" });
  await tracker.start();
  await settle();
  await reloaded(w);
  // Three changes no notice names: a state write, a removed mailbox, and a record with no state
  // write.
  w.clock.advance(1);
  w.store.writeState(busy.mailbox, { ...busy.state, contextPercent: 30, updatedAt: w.clock.now() });
  w.store.remove(done.mailbox);
  await w.store.append(idle.mailbox, "steer", {
    ...request(9),
    runId: idle.runId,
    kind: "steer",
    requestId: idle.requestId!,
    text: "change course",
  });
  const entries = scheduler.entries();
  const reads = readCounters(t, w);
  const { listed, checked } = readSpies(t, w);
  const viewReads = () => listed(idle.mailbox) + listed(busy.mailbox) + checked(done.mailbox);
  scheduler.scan(w.clock.now(), entries);
  // The scan's own turn only takes the listing into the index: no view is read in it.
  assert.equal(viewReads(), 0, "no record listing or content signature in the scan's turn");
  assert.deepEqual(reads.stateReads(), [], "nor a state read");
  assert.equal(rowOf(tracker, "busy")?.contextPercent, 5, "the views wait for their own pass");
  // The pass over the views runs in a turn of its own, over the index the scan left.
  await reloaded(w);
  assert.equal(rowOf(tracker, "busy")?.contextPercent, 30, "the state write shows");
  assert.equal(tracker.status("done"), undefined, "the removed mailbox is gone");
  assert.equal(rowOf(tracker, "idle")?.state, "settling", "the unnamed agent's records are read");
  assert.equal(reads.scans(), 0, "no listing of the tracker's own");
  assert.deepEqual(reads.stateReads(), [], "and no state read");
  // The index was replaced: a later named read does not bring the removed mailbox back.
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(tracker.status("done"), undefined, "still gone after a named read");
  assert.equal(rowOf(tracker, "busy")?.contextPercent, 30);
});

// Mutation tried: `#onReconcile` (through `#load`) clearing the pending names, or cancelling the
// armed reload. Fails: the write named before the scan, and newer than its listing, never shows.
test("status journal (#365): a name pending when a scan arrives keeps its own read", async (t) => {
  const { w, tracker, follower, scheduler } = setup(t);
  const { busy } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const older = scheduler.entries(); // listed before the write below
  w.clock.advance(1);
  w.store.writeState(busy.mailbox, { ...busy.state, contextPercent: 30, updatedAt: w.clock.now() });
  follower.deliver(batch([busy.mailbox]));
  scheduler.scan(w.clock.now(), older);
  assert.equal(rowOf(tracker, "busy")?.contextPercent, 5, "the scan's listing predates the write");
  await reloaded(w);
  assert.equal(rowOf(tracker, "busy")?.contextPercent, 30, "the named read still runs");
});

// Mutation tried: the deferred pass reading the views from the scan's entries rather than the index
// as it stands (named reads since the scan dropped). Fails: the view steps back to the listing.
test("status journal (#365): a name heard between a scan and its view pass is read into the index before the pass", async (t) => {
  const { w, tracker, follower, scheduler } = setup(t);
  const { busy } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const older = scheduler.entries(); // listed before the write below
  w.clock.advance(1);
  w.store.writeState(busy.mailbox, { ...busy.state, contextPercent: 30, updatedAt: w.clock.now() });
  scheduler.scan(w.clock.now(), older);
  follower.deliver(batch([busy.mailbox])); // named after the scan, before its pass
  await reloaded(w);
  assert.equal(rowOf(tracker, "busy")?.contextPercent, 30, "the pass keeps the named write");
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  await settle();
  assert.equal(rowOf(tracker, "busy")?.contextPercent, 30, "and nothing later steps it back");
});

// Mutation tried: `#load` leaving a pending index pass in place after a full read. Fails: the full
// read dropped the timer (#366), so the pass runs in the next named reload, which then checks the
// finished agent too.
test("status journal (#365): a full read while a scan's view pass is pending makes that pass unnecessary", async (t) => {
  const { w, tracker, scheduler, follower } = setup(t);
  const { done, busy } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const { checked } = readSpies(t, w);
  scheduler.scan(w.clock.now()); // the view pass is pending
  w.hc.injectMissed(); // an hc snapshot and its relist: full reads, before the pass is due
  await settle();
  const afterFullReads = checked(done.mailbox);
  assert.ok(afterFullReads > 0, "the full reads passed over the views");
  await reloaded(w);
  assert.equal(checked(done.mailbox), afterFullReads, "the pending pass did not run again");
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(checked(done.mailbox), afterFullReads, "nor is it owed to the next named reload");
});

// Mutations tried: `#scan` calling `#load()` unconditionally (fails the first half: every tick
// lists); the backstop at `health.staleScanMs` alone (fails the first half); and with no overdue
// term (fails the second half: the scope is never listed again).
test("status journal (#365): the periodic scan lists nothing while reconcile scans arrive, and lists once they are overdue", async (t) => {
  const { w, tracker, scheduler } = setup(t);
  await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const { listings, reconcileMs, tickMs } = scope(w);
  assert.ok(reconcileMs > tickMs, "the shipped settings: several ticks per reconcile interval");
  const scans = t.mock.method(w.store, "scan");
  for (let i = 0; i < 4; i++) {
    await w.clock.advanceAsync(reconcileMs);
    await settle();
    scheduler.scan(w.clock.now());
  }
  assert.equal(listings(scans), 0, "every tick ran on the views the scans left");
  // The scans stop reaching the tracker. The last listing ages; the first tick that finds it
  // overdue by one reconcile interval plus one tick lists the scope (a tick falls within one tick
  // of that time, whatever its phase), and no earlier one.
  await w.clock.advanceAsync(reconcileMs + tickMs - 1);
  await settle();
  assert.equal(listings(scans), 0, "not before it is overdue");
  await w.clock.advanceAsync(tickMs);
  await settle();
  assert.equal(listings(scans), 1, "the backstop lists the scope");
  await w.clock.advanceAsync(tickMs);
  await settle();
  assert.equal(listings(scans), 1, "and that listing is recent again");
});

// Covers the backstop's stale flag with no scheduler scan at all (it throws, or none runs).
test("status journal (#365): a mailbox root that stops being readable is flagged stale by the backstop, and each later tick retries", async (t) => {
  const { w, tracker } = setup(t);
  await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const { reconcileMs, tickMs } = scope(w);
  const scans = t.mock.method(w.store, "scan", () => {
    throw new Error("EACCES: injected, scandir");
  });
  const warns = () => w.logger.at("warn").filter((l) => /could not scan mailboxes/.test(l.message));
  await w.clock.advanceAsync(reconcileMs + tickMs);
  await settle();
  assert.equal(scans.mock.callCount(), 1, "the overdue tick lists");
  assert.equal(tracker.snapshot().stale, true, "flagged stale");
  assert.equal(warns().length, 1, "with one warning");
  assert.equal(tracker.all().length, 3, "the rows keep their last view");
  await w.clock.advanceAsync(tickMs);
  await settle();
  assert.equal(scans.mock.callCount(), 2, "the next tick retries");
  assert.equal(warns().length, 1, "and warns no more");
});

// Mutations tried: `#scan` without the `#scanFailure` term. Fails: with the last listing recent, no
// tick retries the failed one. And `#adoptScope` not ending the failure. Fails: no "works again",
// and the ticks keep listing.
test("status journal (#365): after a failed full read, each tick retries until a scan lists the scope again", async (t) => {
  const { w, tracker, follower, scheduler } = setup(t);
  const { busy } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  scheduler.scan(w.clock.now()); // the last listing is recent
  const { listings, tickMs } = scope(w);
  const states = t.mock.method(w.store, "readState", () => {
    throw new Error("EACCES: injected");
  });
  const scans = t.mock.method(w.store, "scan", () => {
    throw new Error("EACCES: injected, scandir");
  });
  // A named read that cannot read its state falls back to the full read, which fails too.
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(scans.mock.callCount(), 1, "the named read fell back to a full read");
  assert.equal(tracker.snapshot().stale, true);
  await w.clock.advanceAsync(tickMs);
  await settle();
  assert.equal(scans.mock.callCount(), 2, "the next tick retries, though a scan came recently");
  // Readable again: a scan arrives and ends the failure.
  states.mock.restore();
  scans.mock.restore();
  const counted = t.mock.method(w.store, "scan");
  scheduler.scan(w.clock.now());
  assert.ok(
    w.logger.at("info").some((l) => l.message === "mailbox scan works again"),
    "the scan's listing ends the failure",
  );
  await w.clock.advanceAsync(tickMs);
  await settle();
  assert.equal(listings(counted), 0, "and the ticks list no more");
});

/** Freezes `value` and everything it holds. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

// Mutation tried: `#load` writing to a state it was given (`Object.assign(entry.state, {})` on
// each entry). Fails: the write to a frozen state throws, and the guard logs the failure.
test("status journal (#365): the tracker never modifies a scan's entries or their states", async (t) => {
  const { w, tracker, follower, scheduler } = setup(t);
  const lead = await launchAgent(w, { label: "lead", state: { usage: usage(1) } });
  w.hc.setStatus(lead.term!.address, { state: "idle" });
  const sub = await launchAgent(w, {
    label: "sub",
    ownerSessionId: lead.state.piSessionId,
    withTerminal: false,
    state: { depth: 2, usage: usage(10) },
  });
  await launchAgent(w, { label: "done", lifecycle: "settled", withRequest: false });
  await tracker.start();
  await settle();
  await reloaded(w);
  const frozen = deepFreeze(structuredClone(scheduler.entries()));
  const before = JSON.stringify(frozen);
  scheduler.scan(w.clock.now(), frozen);
  // Everything that runs on the adopted index afterwards: a named read, the periodic scan.
  follower.deliver(batch([sub.mailbox]));
  await reloaded(w);
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  await settle();
  assert.deepEqual(w.logger.at("error"), [], "nothing failed");
  assert.equal(JSON.stringify(frozen), before, "the entries are as delivered");
  assert.equal(rowOf(tracker, "lead")?.state, "blocked", "the parent waits on its child");
  assert.equal(rowOf(tracker, "sub")?.parentLabel, "lead", "the descendant shows");
  assert.equal(tracker.status("lead")?.treeUsage?.input, 11);
});

// Mutations tried: `#readNamed` taking every cached state (fails: the view steps back to the
// older file); and keeping the index's state whatever the run (fails: the new run's state, older
// by its clock, is not taken).
test("status journal (#365): a cached named read older than the scan's state of the same run does not replace it", async (t) => {
  const { w, tracker, follower, scheduler } = setup(t);
  const { busy } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const older: AgentState = w.store.readState(busy.mailbox)!;
  w.clock.advance(1);
  w.store.writeState(busy.mailbox, { ...busy.state, contextPercent: 30, updatedAt: w.clock.now() });
  scheduler.scan(w.clock.now());
  await reloaded(w);
  assert.equal(rowOf(tracker, "busy")?.contextPercent, 30);
  // The state cache serves the file as it was (an attribute cache on NFS).
  let served: AgentState = older;
  const readState = w.store.readState.bind(w.store);
  t.mock.method(w.store, "readState", (mailbox: string, options?: { cached?: boolean }) =>
    mailbox === busy.mailbox ? served : readState(mailbox, options),
  );
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(rowOf(tracker, "busy")?.contextPercent, 30, "the view does not step back");
  // A newer write of the same run is taken.
  served = { ...older, contextPercent: 50, updatedAt: w.clock.now() + 1 };
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(rowOf(tracker, "busy")?.contextPercent, 50, "a newer state is taken");
  // So is a state of another run, whatever its time.
  served = { ...older, runId: w.ids.uuid(), contextPercent: 70 };
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(rowOf(tracker, "busy")?.contextPercent, 70, "another run's state is taken");
});
