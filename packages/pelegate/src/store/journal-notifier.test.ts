// The notifier of the change journal's shadow mode: lazy series, presence registry, series lock,
// counters and the scan mode that never touches the disk. Fault and crash behaviour is in
// test/faults/journal-writer-faults.test.ts and journal-writer-crash.test.ts.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { randomUUID } from "node:crypto";
import type { MailboxChange } from "../ports/store.ts";
import type { Logger } from "../ports/runtime.ts";
import { scopeDigest } from "../journal/notice.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { readJournal, readRegistry } from "../../test/support/journal-notices.ts";
import type { JournalBatch } from "../ports/journal-follower.ts";
import {
  createJournalNotifier,
  createProcessJournal,
  journalSeriesLockPath,
  type HostResolution,
  type JournalNotifierOptions,
} from "./journal-notifier.ts";
import { journalMigrationLockPath } from "./journal-lock.ts";
import { claimProcessLock, ProcessLockOccupiedError } from "./lock.ts";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
const HOST = "host-a";

let dir: string;
let clock: FakeClock;
let warnings: string[];
let logger: Logger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pelegate-notifier-"));
  clock = new FakeClock(1700000000000);
  warnings = [];
  logger = {
    debug() {},
    info() {},
    warn: (m) => void warnings.push(m),
    error() {},
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const change = (patch: Partial<MailboxChange> = {}): MailboxChange => ({
  kind: "state",
  mailbox: join(dir, "mailboxes", MAILBOX),
  ...patch,
});

function make(patch: Partial<JournalNotifierOptions> = {}, journal: Record<string, unknown> = {}) {
  const settings = settingsWith({ journal: { mode: "shadow", ...journal } as never });
  const host: HostResolution = { ok: true, hostId: HOST, hostname: "alpha" };
  return createJournalNotifier({
    dataRoot: dir,
    settings: () => settings,
    clock,
    logger,
    host: () => host,
    runId: () => randomUUID(),
    pid: process.pid,
    schedule: (fn) => fn(),
    sessionId: "session-1",
    version: "9.9.9-test",
    ...patch,
  });
}

test("nothing is created until the first announced write, and a process that never writes leaves no trace", () => {
  const n = make();
  assert.deepEqual(n.stats(), { written: 0, dropped: 0, failures: 0, rotations: 0, state: "idle" });
  assert.equal(existsSync(join(dir, "journal")), false);
  assert.equal(existsSync(join(dir, "locks")), false);
  n.close();
  assert.equal(existsSync(join(dir, "journal")), false);
});

test("the first write opens one series: marker, epoch, header, registry record and a notice with its fields", () => {
  const n = make({}, {});
  let mono = 1000;
  const timed = make({ monotonicNow: () => mono });
  mono = 1000.25;
  timed.announce(
    change({ kind: "record", recordKind: "to-child", seq: 7, scopeId: "scope-1", durableAt: 1000 }),
  );
  const series = readJournal(dir);
  assert.equal(series.length, 1);
  assert.equal(series[0]!.host, HOST);
  assert.deepEqual(series[0]!.segments, [1]);
  assert.equal(series[0]!.tornBytes, 0);
  assert.deepEqual(series[0]!.notices, [
    {
      kind: "record",
      mailbox: MAILBOX,
      recordKind: "to-child",
      seq: 7,
      scope: scopeDigest("scope-1"),
      at: 1700000000000,
      gapUs: 250,
    },
  ]);
  assert.deepEqual(timed.stats(), {
    written: 1,
    dropped: 0,
    failures: 0,
    rotations: 0,
    state: "open",
  });
  assert.equal(n.stats().state, "idle", "a second notifier that never wrote stays idle");
  timed.close();
});

test("every notice kind is appended in write order to the one series", () => {
  const n = make();
  const kinds = ["created", "state", "record", "processed", "deleted", "removed", "reset"] as const;
  for (const kind of kinds) n.announce(change({ kind }));
  const series = readJournal(dir);
  assert.equal(series.length, 1, "one series for the process");
  assert.deepEqual(
    series[0]!.notices.map((x) => x.kind),
    [...kinds],
  );
  assert.equal(n.stats().written, kinds.length);
  n.close();
});

test("the registry record names the series, host, run, pid, session and version, and carries the counters", () => {
  const n = make();
  n.announce(change());
  const [record] = readRegistry(dir);
  const [series] = readJournal(dir);
  assert.equal(record!.series, series!.series);
  assert.equal(record!.hostId, HOST);
  assert.equal(record!.hostname, "alpha");
  assert.equal(record!.pid, process.pid);
  assert.equal(record!.sessionId, "session-1");
  assert.equal(record!.version, "9.9.9-test");
  assert.match(String(record!.runId), /^[0-9a-f-]{36}$/);
  assert.equal(record!.refreshedAt, 1700000000000);
  assert.deepEqual(record!.stats, {
    written: 0,
    dropped: 0,
    failures: 0,
    rotations: 0,
    state: "open",
  });
  n.close();
});

test("the registry is refreshed every journal.registryRefreshMs with the current counters, and removed on close", () => {
  const n = make({}, { registryRefreshMs: 5000 });
  n.announce(change());
  n.announce(change());
  clock.advance(4999);
  assert.equal(readRegistry(dir)[0]!.refreshedAt, 1700000000000, "not refreshed early");
  clock.advance(1);
  const refreshed = readRegistry(dir)[0]!;
  assert.equal(refreshed.refreshedAt, 1700000005000);
  assert.equal((refreshed.stats as { written: number }).written, 2);
  n.close();
  assert.deepEqual(readRegistry(dir), [], "a clean close removes the record");
  assert.equal(clock.pending, 0, "and cancels the timer");
  assert.equal(n.stats().state, "off");
});

test("the series lock is held for the life of the process and released on close", () => {
  const n = make();
  n.announce(change());
  const [series] = readJournal(dir);
  const lock = journalSeriesLockPath(join(dir, "locks"), HOST, series!.series);
  assert.throws(
    () => claimProcessLock(lock, { name: "probe", owner: { runId: randomUUID(), hostId: HOST } }),
    ProcessLockOccupiedError,
    "a second claimant is refused while the writer lives",
  );
  n.close();
  claimProcessLock(lock, { name: "probe", owner: { runId: randomUUID(), hostId: HOST } })();
});

test("journal.mode scan creates no journal directory, no lock and no registry, and counts nothing", () => {
  const n = make({}, { mode: "scan" });
  for (let i = 0; i < 5; i++) n.announce(change());
  assert.equal(existsSync(join(dir, "journal")), false);
  assert.equal(existsSync(join(dir, "locks")), false);
  assert.deepEqual(n.stats(), { written: 0, dropped: 0, failures: 0, rotations: 0, state: "off" });
  n.close();
});

test("the mode is read on every announce: a snapshot that turns the journal off stops writing", () => {
  let mode: "shadow" | "scan" = "shadow";
  const n = make({ settings: () => settingsWith({ journal: { mode } as never }) });
  n.announce(change());
  mode = "scan";
  n.announce(change());
  assert.equal(readJournal(dir)[0]!.notices.length, 1);
  assert.equal(n.stats().state, "off");
  n.close();
});

test("a path that is not a mailbox directory name is ignored, never written", () => {
  const n = make();
  n.announce(change({ mailbox: join(dir, "mailboxes", "not-a-mailbox") }));
  assert.equal(n.stats().state, "idle");
  assert.equal(existsSync(join(dir, "journal")), false);
  n.close();
});

test("announce never throws, whatever the dependencies do", () => {
  const n = make({
    host: () => {
      throw new Error("resolver defect");
    },
  });
  assert.doesNotThrow(() => n.announce(change()));
  assert.equal(n.stats().failures, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /resolver defect/);
  assert.doesNotThrow(() => n.close());
  assert.doesNotThrow(() => n.close(), "close is idempotent");
  assert.doesNotThrow(() => n.announce(change()), "and a closed notifier ignores writes");
});

test("rotation: notices keep their order across segments and the rotation count follows", () => {
  const n = make({}, { segmentMaxBytes: 65536, retainedSegments: 64 });
  const total = 1500;
  for (let i = 0; i < total; i++)
    n.announce(change({ kind: "record", recordKind: "to-owner", seq: i + 1 }));
  const [series] = readJournal(dir);
  assert.ok(series!.segments.length >= 2, `segments: ${series!.segments.join()}`);
  assert.equal(n.stats().rotations, series!.segments.length - 1);
  assert.deepEqual(
    series!.notices.map((x) => (x.kind === "record" ? x.seq : -1)),
    Array.from({ length: total }, (_, i) => i + 1),
  );
  n.close();
});

test("two notifiers (two processes) get separate series, locks and registry records under one host", () => {
  const a = make();
  const b = make();
  a.announce(change());
  b.announce(change({ mailbox: join(dir, "mailboxes", OTHER) }));
  assert.equal(readJournal(dir).length, 2);
  assert.equal(readRegistry(dir).length, 2);
  assert.equal(
    readdirSync(join(dir, "locks")).filter((n) => n.startsWith("journal-series-")).length,
    2,
  );
  a.close();
  b.close();
});

test("a series opens on a ready journal while another process holds the migration lock, of this host or another (#274)", () => {
  // The journal is ready; then a second process is inside its own (lock-held) ready check.
  const first = make();
  first.announce(change());
  first.close();
  for (const holder of [HOST, "host-b"]) {
    const release = claimProcessLock(journalMigrationLockPath(join(dir, "locks")), {
      name: "another process's migration check",
      owner: { runId: randomUUID(), hostId: holder },
    });
    const n = make();
    n.announce(change());
    release();
    assert.equal(n.stats().state, "open", `lock held by ${holder}: ${warnings.join("; ")}`);
    assert.deepEqual([n.stats().written, n.stats().dropped], [1, 0]);
    n.close();
  }
  assert.deepEqual(warnings, []);
});

test("the retry window runs on the monotonic source: a wall-clock step in either direction neither ends nor extends it", () => {
  let mono = 5000;
  const host: HostResolution = { ok: false, message: "no host id" };
  const settings = settingsWith({ journal: { mode: "shadow", retryMs: 1000 } as never });
  const n = createJournalNotifier({
    dataRoot: dir,
    settings: () => settings,
    clock,
    logger,
    host: () => host,
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
    monotonicNow: () => mono,
    schedule: (fn) => fn(),
  });
  n.announce(change());
  assert.equal(n.stats().state, "failing");
  clock.advance(10 * 60 * 1000); // the wall clock jumps forward: still inside the window
  n.announce(change());
  assert.equal(n.stats().failures, 1, "no second attempt while the monotonic window is open");
  mono += 1000; // the window passes on the monotonic source alone
  n.announce(change());
  assert.equal(n.stats().failures, 2, "one attempt once monotonic time has passed");
  n.close();
});

test("scan mode writes no journal file (#254); the default, journal since #281, announces", () => {
  const settings = settingsWith({ journal: { mode: "scan" } });
  const plain = createJournalNotifier({
    dataRoot: dir,
    settings: () => settings,
    clock,
    logger,
    host: () => ({ ok: true, hostId: HOST, hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
    schedule: (fn) => fn(),
  });
  plain.announce(change());
  plain.announce(change());
  assert.equal(plain.stats().state, "off");
  assert.equal(existsSync(join(dir, "journal")), false);
  assert.equal(existsSync(join(dir, "locks")), false);
  plain.close();

  const defaults = settingsWith();
  assert.equal(defaults.journal.mode, "journal");
  const announcing = createJournalNotifier({
    dataRoot: dir,
    settings: () => defaults,
    clock,
    logger,
    host: () => ({ ok: true, hostId: HOST, hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
    schedule: (fn) => fn(),
  });
  announcing.announce(change());
  assert.equal(announcing.stats().state, "open");
  assert.equal(existsSync(join(dir, "journal")), true);
  announcing.close();
});

test("closing the process journal closes its follower: a later poll delivers nothing (#276)", () => {
  const settings = settingsWith({ journal: { mode: "shadow" } });
  const journal = createProcessJournal({
    dataRoot: dir,
    settings: () => settings,
    clock,
    logger,
    host: () => ({ ok: true, hostId: HOST, hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    schedule: (fn) => fn(),
    version: "9.9.9-test",
  });
  const batches: JournalBatch[] = [];
  journal.follower.subscribe((b) => batches.push(b));
  journal.notices.announce(change());
  journal.follower.poll();
  assert.equal(batches.length, 1, "the open follower delivers to its subscriber");
  journal.close();
  journal.notices.announce(change());
  journal.follower.poll();
  journal.follower.subscribe((b) => batches.push(b));
  journal.follower.poll();
  assert.equal(batches.length, 1, "a closed follower has no subscriber and delivers nothing");
});
