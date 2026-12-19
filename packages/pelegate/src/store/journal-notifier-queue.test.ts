// The notifier's announce queue (#254): announce() only enqueues, the series opens and the notices are
// appended in a drain that runs off the store write's call stack. The queue is bounded, keeps one FIFO
// order, and close() flushes it when the journal is healthy and drops it knowingly when it is not.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { FakeClock } from "../../test/support/fake-clock.ts";
import {
  errno,
  faultyFs,
  readJournal,
  readRegistry,
  type FaultyFs,
} from "../../test/support/journal-notices.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import type { Logger } from "../ports/runtime.ts";
import type { MailboxChange } from "../ports/store.ts";
import {
  createJournalNotifier,
  type JournalNotifier,
  type JournalNotifierOptions,
} from "./journal-notifier.ts";

type N = { mailbox: string; seq: number; gapUs?: number };
const asN = (notices: unknown[]): N[] => notices as N[];

const BOX_A = "0123456789abcdef0123456789abcdef";
const BOX_B = "fedcba9876543210fedcba9876543210";
const RETRY_MS = 5000;

let dir: string;
let clock: FakeClock;
let mono: number;
let fs: FaultyFs;
let warnings: string[];
let infos: string[];
let scheduled: (() => void)[];
let notifier: JournalNotifier;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pelegate-notifier-queue-"));
  clock = new FakeClock(1700000000000);
  mono = 1000;
  fs = faultyFs();
  warnings = [];
  infos = [];
  scheduled = [];
});
afterEach(() => {
  notifier?.close();
  rmSync(dir, { recursive: true, force: true });
});

function make(journal: Record<string, unknown> = {}, patch: Partial<JournalNotifierOptions> = {}) {
  const settings = settingsWith({
    journal: { mode: "journal", retryMs: RETRY_MS, ...journal } as never,
  });
  const logger: Logger = {
    debug() {},
    info: (m) => void infos.push(m),
    warn: (m) => void warnings.push(m),
    error() {},
  };
  notifier = createJournalNotifier({
    dataRoot: dir,
    settings: () => settings,
    clock,
    monotonicNow: () => mono,
    logger,
    host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
    fs,
    schedule: (fn) => void scheduled.push(fn),
    ...patch,
  });
  return notifier;
}

const change = (
  mailbox: string,
  seq: number,
  extra: Partial<MailboxChange> = {},
): MailboxChange => ({
  kind: "record",
  mailbox: join(dir, "mailboxes", mailbox),
  recordKind: "to-child",
  seq,
  ...extra,
});
const runScheduled = () => {
  const todo = scheduled.splice(0);
  for (const fn of todo) fn();
};
const order = () =>
  readJournal(dir)
    .flatMap((s) => asN(s.notices))
    .map((n) => `${String(n.mailbox).slice(0, 1)}${n.seq}`);

test("announce only enqueues: the first announce makes no journal file-system call and creates nothing", () => {
  make();
  notifier.announce(change(BOX_A, 1));
  assert.deepEqual(fs.calls, [], "no fs call on the caller's stack");
  assert.equal(existsSync(join(dir, "journal")), false);
  assert.equal(existsSync(join(dir, "locks")), false);
  assert.equal(scheduled.length, 1, "one drain is scheduled, however many announces follow");
  notifier.announce(change(BOX_A, 2));
  assert.equal(scheduled.length, 1);
  runScheduled();
  assert.deepEqual(order(), ["0".concat("1"), "0".concat("2")]);
  assert.equal(notifier.stats().written, 2);
});

test("the default scheduler drains off the caller's stack, on a later turn", async () => {
  make({}, { schedule: undefined });
  notifier.announce(change(BOX_A, 1));
  assert.equal(notifier.stats().written, 0, "not written synchronously");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(notifier.stats().written, 1);
});

test("the queue is bounded by journal.queueMaxNotices: new notices are dropped, counted, and one warning is logged per episode", () => {
  make({ queueMaxNotices: 16 });
  for (let i = 1; i <= 20; i++) notifier.announce(change(BOX_A, i));
  assert.equal(notifier.stats().dropped, 4);
  assert.equal(warnings.length, 1, "one warning for the episode");
  assert.match(warnings[0]!, /journal\.queueMaxNotices/);
  assert.match(warnings[0]!, /reconcile scan/, "names what covers the loss");
  runScheduled();
  assert.equal(notifier.stats().written, 16);
  assert.deepEqual(
    readJournal(dir).flatMap((s) => asN(s.notices).map((n) => n.seq)),
    Array.from({ length: 16 }, (_, i) => i + 1),
    "the oldest are kept, in order",
  );
  for (let i = 21; i <= 40; i++) notifier.announce(change(BOX_A, i));
  assert.equal(warnings.length, 2, "a new episode after the queue drained warns again");
});

test("order is one FIFO across interleaved mailboxes and across a failing and recovery transition", () => {
  make();
  notifier.announce(change(BOX_A, 1));
  notifier.announce(change(BOX_B, 1));
  notifier.announce(change(BOX_A, 2));
  notifier.announce(change(BOX_B, 2));
  runScheduled();
  assert.deepEqual(order(), ["01", "f1", "02", "f2"]);
  fs.fail("write", errno("ENOSPC"));
  notifier.announce(change(BOX_B, 3));
  notifier.announce(change(BOX_A, 3));
  runScheduled();
  assert.equal(notifier.stats().state, "failing");
  assert.equal(notifier.stats().dropped, 2, "both of the failed drain are counted");
  fs.fail("write", null);
  mono += RETRY_MS;
  notifier.announce(change(BOX_A, 4));
  notifier.announce(change(BOX_B, 4));
  notifier.announce(change(BOX_A, 5));
  runScheduled();
  assert.equal(notifier.stats().state, "open");
  const all = readJournal(dir);
  const recovered = all.find((s) => asN(s.notices).some((n) => n.seq === 4))!;
  assert.deepEqual(
    asN(recovered.notices).map((n) => `${String(n.mailbox).slice(0, 1)}${n.seq}`),
    ["04", "f4", "05"],
    "the new series carries the later notices in announce order",
  );
});

test("close flushes the queue when the journal is healthy", () => {
  make();
  notifier.announce(change(BOX_A, 1));
  notifier.announce(change(BOX_B, 1));
  assert.equal(notifier.stats().written, 0);
  notifier.close();
  assert.deepEqual(order(), ["01", "f1"]);
  assert.equal(warnings.length, 0);
  runScheduled(); // the stale scheduled drain finds nothing and does not throw
});

test("close drops the queue knowingly when the journal is failing: counted, logged once, no fs call", () => {
  make();
  fs.fail("mkdir", errno("EACCES"), (args) => String(args[0]).includes(`${dir}/journal`));
  notifier.announce(change(BOX_A, 1));
  runScheduled();
  assert.equal(notifier.stats().state, "failing");
  const droppedBefore = notifier.stats().dropped;
  warnings.length = 0;
  for (let i = 2; i <= 4; i++) notifier.announce(change(BOX_A, i));
  fs.reset();
  notifier.close();
  assert.deepEqual(fs.calls, [], "nothing is attempted against a failing journal");
  assert.equal(notifier.stats().dropped, droppedBefore + 3);
  assert.equal(warnings.length, 0, "the failure episode already warned: the count goes to info");
  assert.equal(infos.filter((m) => /3 pending notices/.test(m)).length, 1);
});

test("the gap still runs from the store's rename to the append, queue time included", () => {
  make();
  mono = 2000;
  notifier.announce(change(BOX_A, 1, { durableAt: 2000 }));
  mono = 2007.5; // 7.5 ms pass in the queue
  runScheduled();
  const [notice] = readJournal(dir).flatMap((s) => asN(s.notices));
  assert.equal(notice!.gapUs, 7500);
});

test("a scan-mode announce enqueues nothing and schedules nothing", () => {
  make({ mode: "scan" });
  notifier.announce(change(BOX_A, 1));
  assert.equal(scheduled.length, 0);
  assert.deepEqual(fs.calls, []);
});

const queueWarnings = () => warnings.filter((m) => /queue is full/.test(m));

test("the queue-full warning is once per episode: a flush that wrote nothing does not end it, a successful drain does", () => {
  make({ queueMaxNotices: 16 });
  for (let i = 1; i <= 20; i++) notifier.announce(change(BOX_A, i));
  assert.equal(queueWarnings().length, 1);
  fs.fail("write", errno("ENOSPC")); // the drain opens the series, then cannot append: nothing is written
  runScheduled();
  assert.equal(notifier.stats().state, "failing");
  for (let i = 21; i <= 40; i++) notifier.announce(change(BOX_A, i));
  assert.equal(
    queueWarnings().length,
    1,
    "same episode: the drain that wrote nothing did not end it",
  );
  fs.fail("write", null);
  mono += RETRY_MS;
  runScheduled(); // recovers on a new series and appends: the episode ends
  assert.ok(notifier.stats().written > 0);
  for (let i = 41; i <= 70; i++) notifier.announce(change(BOX_A, i));
  assert.equal(queueWarnings().length, 2, "a new episode warns again");
});

test("close in an episode that already warned does not warn again, and still counts and informs", () => {
  make({ queueMaxNotices: 16 });
  for (let i = 1; i <= 20; i++) notifier.announce(change(BOX_A, i));
  assert.equal(queueWarnings().length, 1);
  fs.fail("mkdir", errno("EACCES"), (args) => String(args[0]).includes(`${dir}/journal`));
  runScheduled();
  assert.equal(notifier.stats().state, "failing");
  warnings.length = 0;
  for (let i = 21; i <= 24; i++) notifier.announce(change(BOX_A, i));
  const before = notifier.stats().dropped;
  notifier.close();
  assert.equal(warnings.length, 0, "no second warning in the episode");
  assert.equal(notifier.stats().dropped, before + 4);
  assert.equal(infos.filter((m) => /4 pending notices/.test(m)).length, 1);
});

// Dropped notices as evidence for the owner's journal alerts and reconcile scan (#271).
type Rec = { closedAt?: number; refreshedAt: number; stats: { dropped: number; state: string } };
const records = () => readRegistry(dir) as unknown as Rec[];
/** Opens the series with one notice, then overflows the queue by `over` in one turn. */
function overflow(over: number) {
  make({ queueMaxNotices: 16, registryRefreshMs: 30000 });
  notifier.announce(change(BOX_A, 0));
  runScheduled();
  assert.equal(records()[0]!.stats.dropped, 0);
  for (let i = 1; i <= 16 + over; i++) notifier.announce(change(BOX_A, i));
}

test("the first drop of a healthy series is on its registry record after the next drain, not the next refresh", () => {
  overflow(3);
  runScheduled();
  assert.equal(records()[0]!.stats.dropped, 3, "published without a refresh tick");
  fs.reset();
  for (let i = 1; i <= 20; i++) notifier.announce(change(BOX_B, i));
  runScheduled();
  assert.equal(
    fs.calls.filter((c) => c === "writeFileAtomic").length,
    0,
    "a record that already shows a drop is not rewritten per drain",
  );
});

test("close within journal.registryStaleMs of a drop keeps the record, marked closedAt, with the drops", () => {
  overflow(3);
  runScheduled();
  clock.advance(1000);
  mono += 1000;
  notifier.close();
  const [record, ...rest] = records();
  assert.equal(rest.length, 0);
  assert.equal(record!.closedAt, clock.now());
  assert.equal(record!.refreshedAt, clock.now(), "fresh from the close, so the owner reads it");
  assert.equal(record!.stats.state, "off");
  assert.equal(record!.stats.dropped, 3);
});

test("close drops a failing queue: those drops alone keep the record, marked closedAt", () => {
  // A retry window longer than registryStaleMs, so the failure's own drop is too old to keep the
  // record and only the drops close() counts can.
  make({ queueMaxNotices: 16, retryMs: 600000 });
  const staleMs = settingsWith().journal.registryStaleMs;
  notifier.announce(change(BOX_A, 0));
  runScheduled();
  notifier.announce(change(BOX_A, 1));
  fs.fail("write", errno("ENOSPC"));
  runScheduled();
  assert.equal(notifier.stats().state, "failing");
  mono += staleMs + 1;
  clock.advance(staleMs + 1);
  for (let i = 2; i <= 4; i++) notifier.announce(change(BOX_A, i));
  notifier.close();
  const [record, ...rest] = records();
  assert.equal(rest.length, 0, "the failed series' record, not a second one");
  assert.equal(record!.closedAt, clock.now());
  assert.equal(record!.stats.dropped, 4);
});

test("close long after the last drop removes the record, as a clean close does (negative control)", () => {
  overflow(3);
  runScheduled();
  mono += settingsWith().journal.registryStaleMs;
  notifier.close();
  assert.deepEqual(records(), []);
});

test("an unwritable registry costs one prompt write per series, not one per drain", () => {
  overflow(3);
  fs.fail("writeFileAtomic", errno("EACCES"));
  fs.reset();
  runScheduled();
  for (let i = 1; i <= 20; i++) notifier.announce(change(BOX_B, i));
  runScheduled();
  assert.equal(fs.calls.filter((c) => c === "writeFileAtomic").length, 1);
});
