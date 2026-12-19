// The status tracker driven by the change journal (#280): the follower's changed mailboxes name
// what to re-read, and reconcile reasons and reconcile scans read everything. The follower and the
// reconcile scheduler are stubs that serve the shapes of their ports, so these tests drive the
// tracker's discovery directly; the real follower and scheduler have their own tests.
import assert from "node:assert/strict";
import { basename } from "node:path";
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
import { serviceWorld } from "../../test/support/service-harness.ts";
import { FakeSessions, launchAgent, settle } from "../../test/support/status-world.ts";
import { request, settingsWith } from "../../test/support/store-fixtures.ts";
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

/** A scheduler whose scans the test runs. */
function stubScheduler() {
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
  const scan = (at: number) => {
    for (const subscriber of subscribers)
      subscriber({ at, triggers: ["interval"], reasons: [], entries: [], issues: [] });
  };
  return { reconcile, scan, subscribers };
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
        gapsUs: [],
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
  const scheduler = stubScheduler();
  const watch = t.mock.method(w.store, "watchAll", () => () => {});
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
  const signature = t.mock.method(w.store, "contentSignature");
  const count =
    (spy: typeof names | typeof signature) =>
    (mailbox: string): number =>
      spy.mock.calls.filter((c) => c.arguments[0] === mailbox).length;
  return { listed: count(names), checked: count(signature) };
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
  assert.equal(scans.mock.callCount(), 1, "one coalesced reload");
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
  const { listed } = readSpies(t, w);
  const elsewhere = w.store.locate("another-scope", "worker");
  follower.deliver(
    batch([
      { mailbox: elsewhere, scopes: ["another-scope"] },
      { mailbox: busy.mailbox, scopes: ["a-third-scope"] },
    ]),
  );
  await reloaded(w);
  assert.equal(scans.mock.callCount(), 0, "no reload for foreign notices");
  assert.equal(listed(busy.mailbox), 0);
  // Positive control: the same batch with our mailbox named with our digest reloads once.
  follower.deliver(
    batch([
      { mailbox: elsewhere, scopes: ["another-scope"] },
      { mailbox: busy.mailbox, scopes: [w.identity.scopeId] },
    ]),
  );
  await reloaded(w);
  assert.equal(scans.mock.callCount(), 1);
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
  const scans = t.mock.method(w.store, "scan");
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
    assert.equal(scans.mock.callCount(), i + 1, `${name}: one reload`);
    assert.ok(listed(idle.mailbox) > before, `${name}: the mailbox is read`);
  }
});

test("status journal (#280): a batch with a reconcile reason reads every mailbox", async (t) => {
  const { w, tracker, follower } = setup(t);
  const { done, idle, busy } = await fleet(w);
  await tracker.start();
  await settle();
  await reloaded(w);
  const { listed, checked } = readSpies(t, w);
  const gap: ReconcileReason = {
    kind: "gap",
    series: "host-a/series-1",
    reason: "crc",
    segment: 0,
    offset: 0,
  };
  follower.deliver(batch([busy.mailbox], [gap]));
  await reloaded(w);
  assert.ok(listed(idle.mailbox) > 0, "an unnamed agent is read");
  assert.ok(checked(done.mailbox) > 0, "and a finished one is checked");
  // Negative control: the same batch without the reason reads only the named mailbox.
  const before = listed(idle.mailbox);
  follower.deliver(batch([busy.mailbox]));
  await reloaded(w);
  assert.equal(listed(idle.mailbox), before);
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
