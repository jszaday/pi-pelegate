// The reconcile scan over the real store (docs/design-mailbox-journal.md section 5.6, #278): a mailbox
// that a writer with no journal hook creates under a root timestamp the file system hides (an NFS
// attribute cache) is found by the scheduler's scan within journal.reconcileMs, while the watch poll's
// cached root listing still hides it, and the watch poll sees it on its next tick after the scan. In
// scan and shadow modes the ordinary poll finds such a mailbox too, after mailbox.rootRelistMaxMs; the
// settings here put that bound far past the reconcile interval, so only the reconcile path can find it
// in time.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { KINDS } from "../src/kinds/registry.ts";
import type { ReconcileScan } from "../src/ports/journal-reconcile.ts";
import type { Settings } from "../src/settings/schema.ts";
import { createReconcileScheduler } from "../src/services/journal-reconcile.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { agentState, settingsWith } from "./support/store-fixtures.ts";

const OWN = "scope-own";
const HOUR = 3_600_000;
const settings = settingsWith({
  journal: { reconcileMs: 5000 },
  mailbox: { rootRelistMaxMs: 600_000 },
});
const POLL = settings.mailbox.watchFallbackPollMs;
const silent = { debug() {}, info() {}, warn() {}, error() {} };

let dir: string;
let clock: FakeClock;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pelegate-reconcile-"));
  // An hour past every file's real mtime, so the root's mtime is older than the granularity guard
  // and the watch poll trusts its cached listing.
  clock = new FakeClock(Date.now() + HOUR);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const root = () => join(dir, "mailboxes");

function makeStore(s: Settings = settings): FileMailboxStore {
  // No change sink: this store announces nothing, as a writer with no journal hook.
  return new FileMailboxStore({
    mailboxRoot: root(),
    peersRoot: join(dir, "peers"),
    locksDir: join(dir, "locks"),
    kinds: KINDS,
    settings: () => s,
    clock,
    logger: silent,
    scopeIndexPath: join(dir, "mailbox-scope-index.json"),
  });
}

function seed(label: string, scope = OWN): void {
  const writer = makeStore(); // another process: this session's store hears nothing of it
  writer.writeState(writer.locate(scope, label), agentState({ scopeId: scope, label }));
}

function age(): void {
  const old = new Date(Date.now() - HOUR);
  utimesSync(root(), old, old);
}

/** Creates `label` without changing what stat says of the root. */
function seedHidden(label: string): void {
  const before = statSync(root());
  seed(label);
  utimesSync(root(), before.atime, before.mtime);
}

async function session() {
  for (const label of ["a", "b"]) seed(label);
  for (const label of ["x", "y"]) seed(label, "scope-other");
  age();
  const store = makeStore();
  let pollChanges = 0;
  const stopWatch = store.watchAll(() => (pollChanges += 1), { scopeId: OWN });
  const scheduler = createReconcileScheduler({
    clock,
    logger: silent,
    settings,
    store,
    scopeId: OWN,
  });
  const scans: ReconcileScan[] = [];
  scheduler.subscribe((scan) => void scans.push(scan));
  await scheduler.start();
  clock.advance(0);
  const labels = (scan: ReconcileScan | undefined) =>
    (scan?.entries ?? []).map((e) => e.state.label).sort();
  return {
    scans,
    labels,
    pollChanges: () => pollChanges,
    stop: async () => {
      await scheduler.stop();
      stopWatch();
    },
  };
}

test("a mailbox a writer with no hook hides from the root's timestamp is found within journal.reconcileMs, then by the next poll", async () => {
  const s = await session();
  try {
    assert.deepEqual(s.labels(s.scans[0]), ["a", "b"]);
    clock.advance(POLL); // the poll has listed the root: its cache is warm
    const createdAt = clock.now();
    seedHidden("late");
    // Just short of the interval: neither the poll nor the scan has seen it.
    clock.advance(settings.journal.reconcileMs - POLL - 1);
    assert.equal(s.pollChanges(), 0, "the poll's cached listing hides the new mailbox");
    assert.equal(s.scans.length, 1);
    clock.advance(1);
    assert.equal(s.scans.length, 2);
    assert.deepEqual(s.scans[1]!.triggers, ["interval"]);
    assert.deepEqual(s.labels(s.scans[1]), ["a", "b", "late"], "the forced listing found it");
    assert.ok(s.scans[1]!.at - createdAt <= settings.journal.reconcileMs);
    assert.equal(s.pollChanges(), 0, "found by the reconcile path, not the poll");
    // The forced listing refreshed the poll's cache: the next tick reports the mailbox.
    clock.advance(POLL);
    assert.equal(s.pollChanges(), 1, "the poll sees it one tick after the reconcile scan");
  } finally {
    await s.stop();
  }
});

test("control: without the reconcile scan the poll still hides the mailbox long past journal.reconcileMs", async () => {
  for (const label of ["a", "b"]) seed(label);
  age();
  const store = makeStore();
  let pollChanges = 0;
  const stopWatch = store.watchAll(() => (pollChanges += 1), { scopeId: OWN });
  try {
    clock.advance(POLL);
    seedHidden("late");
    clock.advance(settings.journal.reconcileMs * 10);
    assert.equal(pollChanges, 0, "the cached listing stands until mailbox.rootRelistMaxMs");
    clock.advance(settings.mailbox.rootRelistMaxMs);
    assert.equal(pollChanges, 1, "and the poll finds it after that bound");
  } finally {
    stopWatch();
  }
});

test("a gap the follower reports runs the forced scan at once, with the poll's cache still young", async () => {
  // A reason scan comes right after the last listing, where the cache is trusted: only a forced
  // listing finds the mailbox. (Mutation: the store's scan reusing the cached listing -> not found.)
  for (const label of ["a", "b"]) seed(label);
  age();
  const store = makeStore();
  const stopWatch = store.watchAll(() => undefined, { scopeId: OWN });
  let deliver: ((batch: never) => void) | undefined;
  const scheduler = createReconcileScheduler({
    clock,
    logger: silent,
    settings,
    store,
    scopeId: OWN,
    follower: {
      subscribe: (fn) => ((deliver = fn as never), () => undefined),
      poll() {},
      wakeOnChange: () => () => undefined,
      close() {},
    },
  });
  const found: string[][] = [];
  scheduler.subscribe((scan) => void found.push(scan.entries.map((e) => e.state.label).sort()));
  try {
    await scheduler.start();
    clock.advance(0);
    seedHidden("late");
    deliver?.({
      at: clock.now(),
      active: true,
      complete: true,
      changed: [],
      reconcile: [{ kind: "gap", series: "h/s", reason: "corrupt", segment: 1, offset: 0 }],
      series: { found: 0, created: 0, tornCompleted: 0 },
    } as never);
    clock.advance(0);
    assert.deepEqual(found, [
      ["a", "b"],
      ["a", "b", "late"],
    ]);
  } finally {
    await scheduler.stop();
    stopWatch();
  }
});
