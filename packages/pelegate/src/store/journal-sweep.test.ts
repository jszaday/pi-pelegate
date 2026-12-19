// Dead-series removal (#256, docs/design-mailbox-journal.md section 5.5). Each test names the
// mutation of store/journal-sweep.ts (or the writer's path check) it exists to kill.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { FakeClock } from "../../test/support/fake-clock.ts";
import {
  EPOCH,
  HOST,
  journalDir,
  mailboxName,
  notice,
  openSeries,
  writeMarker,
  writeRegistry,
} from "../../test/support/journal-series-fixtures.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import type { JournalBatch } from "../ports/journal-follower.ts";
import type { MailboxChange } from "../ports/store.ts";
import { SeriesWriter } from "../journal/writer.ts";
import { LIMITS } from "../../test/support/journal-fixtures.ts";
import { createJournalFollower } from "./journal-follower.ts";
import { journalSeriesLockPath } from "./journal-lock.ts";
import { createProcessJournal } from "./journal-notifier.ts";
import {
  nodeSeriesLocks,
  nodeSweepFs,
  sweepJournal,
  type JournalSweepOptions,
  type SweepFs,
} from "./journal-sweep.ts";
import { claimProcessLock } from "./lock.ts";

const OTHER = "host-b";
const RUN = "22222222-2222-4222-8222-222222222222";
const MIN = 60_000;
const RETENTION = 10 * MIN; // journal.segmentRetentionMs default
const FOREIGN = 24 * 60 * MIN; // journal.foreignSeriesRetentionMs default
const settings = settingsWith({});

/** A pid no process has: a child that already exited. */
function deadPid(): number {
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(pid);
  return pid;
}

const locksOf = (dir: string) => join(dirname(dir), "locks");

/** A series lock as the writer's claim leaves it, hand-written so its owner can be any process. */
function writeSeriesLock(
  dir: string,
  series: string,
  owner: { pid: number; runId: string; linuxBirth?: { bootId: string; startTicks: string } },
  host = HOST,
): string {
  const id = randomUUID();
  const lock = journalSeriesLockPath(locksOf(dir), host, series);
  mkdirSync(lock, { recursive: true });
  writeFileSync(
    join(lock, `${owner.pid}-${id}`),
    JSON.stringify({
      pid: owner.pid,
      id,
      runId: owner.runId,
      hostId: host,
      ...(owner.linuxBirth ? { linuxBirth: owner.linuxBirth } : {}),
    }),
  );
  return lock;
}

/** Sets the mtime of everything under `path` (and itself) to `at`. */
function age(path: string, at: number): void {
  const s = at / 1000;
  const walk = (p: string): void => {
    try {
      for (const name of readdirSync(p)) walk(join(p, name));
    } catch {}
    utimesSync(p, s, s);
  };
  walk(path);
}

/** A dead series of `host` written at `at`: a segment with one notice and a stale record. */
function deadSeries(dir: string, series: string, at: number, host = HOST, record = true): void {
  const w = openSeries(dir, series, EPOCH, host);
  w.append(notice(mailboxName(1)));
  w.close();
  if (record) writeRegistry(dir, series, { refreshedAt: at, dropped: 0, runId: RUN }, host);
  age(join(dir, EPOCH, host, series), at);
  if (record) age(join(dir, "registry", host, `${series}.json`), at);
}

const exists = (dir: string, series: string, host = HOST) =>
  existsSync(join(dir, EPOCH, host, series));
const recordExists = (dir: string, series: string, host = HOST) =>
  existsSync(join(dir, "registry", host, `${series}.json`));

function run(dir: string, now: number, over: Partial<JournalSweepOptions> = {}) {
  const clock = new FakeClock(now);
  return sweepJournal({
    journalDir: dir,
    hostId: HOST,
    settings: () => settings,
    clock: { ...clock, now: () => now, sleep: async () => {} } as never,
    runId: () => randomUUID(),
    locks: nodeSeriesLocks(locksOf(dir), HOST),
    ...over,
  });
}

function setup(t: TestContext) {
  const dir = journalDir(t);
  writeMarker(dir);
  const t0 = Date.now() - 2 * FOREIGN;
  return { dir, t0 };
}

// -- this host ---------------------------------------------------------------------------------

test("a dead writer's series is removed only after journal.segmentRetentionMs, record last, lock released", async (t) => {
  // Kills: dropping the window from both the cheap first look and the judgement (either alone is
  // backed by the other here). The record-last order is not observable here; the crash test below
  // has it.
  const { dir, t0 } = setup(t);
  deadSeries(dir, "s1", t0);
  writeSeriesLock(dir, "s1", { pid: deadPid(), runId: RUN });
  const early = await run(dir, t0 + RETENTION); // exactly the window: not yet older than it
  assert.equal(early.removedSeries, 0);
  assert.ok(exists(dir, "s1"));
  const report = await run(dir, t0 + RETENTION + 1);
  assert.equal(report.removedSeries, 1);
  assert.equal(exists(dir, "s1"), false);
  assert.equal(recordExists(dir, "s1"), false);
  assert.equal(existsSync(journalSeriesLockPath(locksOf(dir), HOST, "s1")), false, "lock released");
  assert.ok(
    existsSync(join(dir, EPOCH, HOST)),
    "this host's directory in the marker's epoch stays",
  );
  assert.deepEqual(report.issues, []);
});

test("a cleanly closed series (no record, no lock) is removed after the window; a fresh segment keeps it", async (t) => {
  // Kills: dropping the window from the judgement alone (the cheap look passes a series with no
  // record and old directories), and dropping the newest file's time from the snapshot.
  const { dir, t0 } = setup(t);
  deadSeries(dir, "closed", t0, HOST, false);
  deadSeries(dir, "recent", t0, HOST, false);
  age(join(dir, EPOCH, HOST, "recent", "000000000001.seg"), t0 + RETENTION);
  const report = await run(dir, t0 + RETENTION + 1);
  assert.equal(report.removedSeries, 1);
  assert.equal(exists(dir, "closed"), false);
  assert.ok(exists(dir, "recent"), "a segment written within the window keeps the series");
});

test("a registry record younger than journal.registryStaleMs keeps a series whose lock proves its writer dead (colliding host id, section 12.4)", async (t) => {
  // Kills: dropping the registry-staleness condition for this host (both looks use it). The stale
  // age is set above the retention here, so the segments' window alone would let the series go.
  const { dir, t0 } = setup(t);
  const long = settingsWith({
    journal: { segmentRetentionMs: 2 * MIN, registryStaleMs: 30 * MIN } as never,
  });
  deadSeries(dir, "s1", t0);
  writeSeriesLock(dir, "s1", { pid: deadPid(), runId: RUN });
  const kept = await run(dir, t0 + 10 * MIN, { settings: () => long });
  assert.equal(kept.removedSeries, 0);
  assert.ok(exists(dir, "s1"));
  const removed = await run(dir, t0 + 30 * MIN + 1, { settings: () => long });
  assert.equal(removed.removedSeries, 1);
  // A closed writer's evidence record (closedAt) is kept the same way until it is stale (#271).
});

test("a live writer's series is never removed, however old its files and record look", async (t) => {
  // Kills: claiming the lock without reading the holder first and ignoring `busy` together (the
  // live claim is refused by the lock code too, so either check alone is backed by the other).
  const { dir, t0 } = setup(t);
  deadSeries(dir, "s1", t0);
  const release = claimProcessLock(journalSeriesLockPath(locksOf(dir), HOST, "s1"), {
    owner: { runId: RUN, hostId: HOST },
  });
  t.after(release);
  const report = await run(dir, t0 + FOREIGN * 2);
  assert.equal(report.removedSeries, 0);
  assert.equal(report.keptLive, 1);
  assert.ok(exists(dir, "s1"));
  assert.ok(recordExists(dir, "s1"));
  assert.deepEqual(report.issues, []);
});

test("a pid in use does not count as dead: only the lock's birth record can show it is another process", async (t) => {
  // Kills: treating an unverifiable lock as dead at the read and at the claim together (on Linux;
  // elsewhere the pid reads as alive and the series is kept as live).
  const { dir, t0 } = setup(t);
  deadSeries(dir, "nobirth", t0);
  // This live process's pid with no birth record: on Linux unverifiable, elsewhere alive.
  writeSeriesLock(dir, "nobirth", { pid: process.pid, runId: RUN });
  const now = t0 + RETENTION + 1;
  const report = await run(dir, now);
  assert.ok(exists(dir, "nobirth"), "kept");
  assert.equal(report.removedSeries, 0);
  if (process.platform === "linux") {
    assert.equal(report.keptUnverifiable, 1);
    assert.match(report.issues.join("\n"), /cannot be proven gone.*nothing is removed by guess/);
    // The same pid with a birth record of another process (another start time): the writer is
    // dead and the pid was reused, which the lock code tells apart.
    deadSeries(dir, "reused", t0);
    const bootId = nodeFs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    writeSeriesLock(dir, "reused", {
      pid: process.pid,
      runId: RUN,
      linuxBirth: { bootId, startTicks: "1" },
    });
    const again = await run(dir, now);
    assert.equal(
      exists(dir, "reused"),
      false,
      "a reused pid with another start time is a dead writer",
    );
    assert.ok(exists(dir, "nobirth"));
    assert.equal(again.removedSeries, 1);
  }
});

test("under the lock the series is judged again: a record refreshed meanwhile keeps it", async (t) => {
  // Kills: dropping the whole re-check under the lock. Dropping only its record comparison is not
  // killed here: the refreshed record also fails the window check of the re-check.
  const { dir, t0 } = setup(t);
  deadSeries(dir, "s1", t0);
  const now = t0 + RETENTION + 1;
  const locks = nodeSeriesLocks(locksOf(dir), HOST);
  const report = await run(dir, now, {
    locks: {
      ...locks,
      claim: (host, series, runId) => {
        const claim = locks.claim(host, series, runId);
        // The writer comes back between the judgement and the claim (a PID namespace, #40).
        writeRegistry(dir, "s1", { refreshedAt: now, dropped: 0, runId: RUN });
        return claim;
      },
    },
  });
  assert.equal(report.removedSeries, 0);
  assert.ok(exists(dir, "s1"));
  assert.equal(
    existsSync(journalSeriesLockPath(locksOf(dir), HOST, "s1")),
    false,
    "claim released",
  );
});

test("a crash after the segments leaves the record, and the next sweep finishes it; a leftover lock is retired", async (t) => {
  // Kills: removing the record before the segment directories, and dropping the orphan-lock pass.
  const { dir, t0 } = setup(t);
  deadSeries(dir, "s1", t0);
  const now = t0 + RETENTION + 1;
  const crash: SweepFs = {
    ...nodeSweepFs,
    unlink: (path) => {
      if (path.endsWith("s1.json")) throw Object.assign(new Error("EIO: crash"), { code: "EIO" });
      nodeSweepFs.unlink(path);
    },
  };
  const first = await run(dir, now, { fs: crash });
  assert.equal(exists(dir, "s1"), false, "segments went first");
  assert.ok(recordExists(dir, "s1"), "the record is still there for the next sweep");
  assert.equal(first.issues.length, 1);
  // A sweep that died holding the lock leaves it behind with no series.
  writeSeriesLock(dir, "gone", { pid: deadPid(), runId: RUN });
  const second = await run(dir, now);
  assert.equal(recordExists(dir, "s1"), false);
  assert.equal(second.removedRecords, 1);
  assert.equal(second.removedLocks, 1);
  assert.equal(existsSync(journalSeriesLockPath(locksOf(dir), HOST, "gone")), false);
});

test("a series lock held live with no series yet (a writer between its claim and its directory) is left alone", async (t) => {
  // Kills: dropping both the holder check and the claim's result check in the leftover-lock pass
  // (the lock code refuses to claim a live lock, so either check alone is backed by the other).
  const { dir, t0 } = setup(t);
  const release = claimProcessLock(journalSeriesLockPath(locksOf(dir), HOST, "opening"), {
    owner: { runId: RUN, hostId: HOST },
  });
  t.after(release);
  const report = await run(dir, t0 + FOREIGN * 2);
  assert.equal(report.removedLocks, 0);
  assert.deepEqual(report.issues, []);
  assert.ok(existsSync(journalSeriesLockPath(locksOf(dir), HOST, "opening")));
});

// -- other hosts --------------------------------------------------------------------------------

test("a foreign series ages out only after journal.foreignSeriesRetentionMs, and its lock is never touched", async (t) => {
  // Kills: using this host's window for another host's series, and claiming another host's lock.
  const { dir, t0 } = setup(t);
  deadSeries(dir, "f1", t0, OTHER);
  const lock = writeSeriesLock(dir, "f1", { pid: deadPid(), runId: RUN }, OTHER);
  const withinWindow = await run(dir, t0 + FOREIGN);
  assert.equal(
    withinWindow.removedSeries,
    0,
    "a dead series of this host would be gone; a foreign one is not",
  );
  assert.ok(exists(dir, "f1", OTHER));
  const after = await run(dir, t0 + FOREIGN + 1);
  assert.equal(after.removedSeries, 1);
  assert.equal(exists(dir, "f1", OTHER), false);
  assert.equal(recordExists(dir, "f1", OTHER), false);
  assert.ok(existsSync(lock), "another host's lock is never claimed or removed");
  assert.equal(existsSync(join(dir, EPOCH, OTHER)), false, "the emptied host directory went");
  assert.equal(existsSync(join(dir, "registry", OTHER)), false);
});

test("removing another host's series is logged at info with its name and idle time; this host's own stays at debug", async (t) => {
  // Kills: logging a foreign removal at debug (or not at all), and logging this host's own at info.
  const { dir, t0 } = setup(t);
  deadSeries(dir, "f1", t0, OTHER);
  deadSeries(dir, "own1", t0);
  writeSeriesLock(dir, "own1", { pid: deadPid(), runId: RUN });
  const infos: { text: string; data: unknown }[] = [];
  const logger = {
    debug() {},
    info: (text: string, data?: unknown) => void infos.push({ text, data }),
    warn() {},
    error() {},
  };
  const report = await run(dir, t0 + FOREIGN + 1000, { logger });
  assert.equal(report.removedSeries, 2);
  assert.equal(infos.length, 1, "only the foreign removal is logged at info");
  const [line] = infos;
  assert.ok(line?.text.includes(`${OTHER}/f1`), line?.text);
  assert.ok(line?.text.includes("foreignSeriesRetentionMs"), line?.text);
  assert.deepEqual(line?.data, { series: `${OTHER}/f1`, own: false, idleMs: FOREIGN + 1000 });
});

test("a foreign record refreshed within the window keeps its series, however old the segments", async (t) => {
  // Kills: dropping the record from both looks of the foreign judgement. Dropping it from the full
  // judgement alone is not killed: the cheap first look already keeps a young record's series.
  const { dir, t0 } = setup(t);
  deadSeries(dir, "f1", t0, OTHER);
  const now = t0 + FOREIGN * 2;
  writeRegistry(dir, "f1", { refreshedAt: now - FOREIGN, dropped: 0, runId: RUN }, OTHER);
  const report = await run(dir, now);
  assert.equal(report.removedSeries, 0);
  assert.ok(exists(dir, "f1", OTHER));
});

test("a foreign series directory just created (no segment, no record yet) is not removed", async (t) => {
  // Kills: leaving the directories' own mtimes out of both looks. Leaving them out of the snapshot
  // alone is not killed: the cheap first look judges the same times with the same window.
  const { dir, t0 } = setup(t);
  mkdirSync(join(dir, EPOCH, OTHER, "new"), { recursive: true });
  const report = await run(dir, Date.now());
  assert.equal(report.removedSeries, 0);
  assert.ok(exists(dir, "new", OTHER));
  void t0;
});

// -- leftovers, symlinks, epochs ------------------------------------------------------------------

test("abandoned temporaries go by age and pid; a live pid keeps one", async (t) => {
  // Kills: removing a temporary whose pid is alive, and ignoring the age.
  const { dir, t0 } = setup(t);
  const registry = join(dir, "registry", HOST);
  mkdirSync(registry, { recursive: true });
  const dead = join(registry, `s.json.${deadPid()}.0a0b0c0d.tmp`);
  const live = join(registry, `s.json.${process.pid}.0a0b0c0d.tmp`);
  const young = join(registry, `t.json.${deadPid()}.0a0b0c0d.tmp`);
  const root = join(dir, `format.json.${deadPid()}.0a0b0c0d.tmp`);
  for (const p of [dead, live, young, root]) writeFileSync(p, "{}");
  for (const p of [dead, live, root]) age(p, t0);
  const now = t0 + RETENTION + 1;
  age(young, now);
  const report = await run(dir, now);
  assert.equal(existsSync(dead), false);
  assert.ok(existsSync(live), "a pid in use keeps it");
  assert.ok(existsSync(young), "a temporary within the window is a write in progress");
  assert.ok(
    existsSync(root),
    "the marker's temporary has no known host, so it takes the foreign window",
  );
  assert.equal(report.removedTemporaries, 1);
  await run(dir, t0 + FOREIGN + 1);
  assert.equal(existsSync(root), false);
});

test("a symlinked series directory is never followed", async (t) => {
  // Kills: judging entries with stat instead of lstat.
  const { dir, t0 } = setup(t);
  const outside = join(dirname(dir), "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "000000000001.seg"), "keep");
  age(outside, t0);
  mkdirSync(join(dir, EPOCH, HOST), { recursive: true });
  nodeFs.symlinkSync(outside, join(dir, EPOCH, HOST, "link"));
  await run(dir, t0 + FOREIGN * 2);
  assert.ok(existsSync(join(outside, "000000000001.seg")));
});

test("a symlinked journal directory is not followed, and the sweep says so in one issue", async (t) => {
  // Kills: following the link at the journal directory, and returning silently there.
  const { dir, t0 } = setup(t);
  deadSeries(dir, "s1", t0);
  const link = join(dirname(dir), "journal-link");
  nodeFs.symlinkSync(dir, link);
  const report = await run(link, t0 + RETENTION + 1);
  assert.equal(report.removedSeries, 0);
  assert.ok(exists(dir, "s1"));
  assert.equal(report.issues.length, 1);
  assert.match(report.issues[0]!, /not a real directory/);
  assert.deepEqual(
    (await run(join(dirname(dir), "absent"), t0)).issues,
    [],
    "no journal: no issue",
  );
});

test("epochs: an emptied old epoch goes, the marker's epoch never does, and a fresh empty epoch (a bump in progress) stays", async (t) => {
  // Kills: removing the marker's epoch, and dropping the age guard on an epoch nobody emptied.
  const { dir, t0 } = setup(t);
  const old = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const bump = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  mkdirSync(join(dir, EPOCH));
  age(join(dir, EPOCH), t0);
  const w = openSeries(dir, "s-old", old);
  w.close();
  age(join(dir, old), t0);
  mkdirSync(join(dir, bump));
  const now = t0 + RETENTION + 1;
  await run(dir, now);
  assert.equal(
    existsSync(join(dir, old)),
    false,
    "the old epoch's dead series and then the epoch went",
  );
  assert.ok(existsSync(join(dir, bump)), "a fresh empty epoch is kept");
  assert.ok(existsSync(join(dir, EPOCH)), "the marker's epoch is kept");
  // With no readable marker every epoch counts as current.
  rmSync(join(dir, "format.json"));
  age(join(dir, bump), t0);
  await run(dir, now);
  assert.ok(existsSync(join(dir, bump)));
});

// -- readers and writers --------------------------------------------------------------------------

test("a follower that has a removed series reports it vanished and keeps reading the others", async (t) => {
  // Kills (follower): dropping #dropVanished's reason, or failing the poll on a vanished series.
  const { dir, t0 } = setup(t);
  deadSeries(dir, "dead", t0);
  const live = openSeries(dir, "live");
  const clock = new FakeClock(Date.now());
  const follower = createJournalFollower({
    journalDir: dir,
    settings: () => settingsWith({ journal: { mode: "journal" } }),
    clock,
  });
  t.after(() => follower.close());
  const batches: JournalBatch[] = [];
  follower.subscribe((b) => batches.push(b));
  follower.poll();
  // A reader that lagged: removal happens while it still has unread bytes of the dead series.
  const report = await run(dir, t0 + RETENTION + 1);
  assert.equal(report.removedSeries, 1);
  live.append(notice(mailboxName(7)));
  follower.poll();
  const batch = batches.at(-1)!;
  assert.equal(batch.complete, true);
  assert.deepEqual(batch.reconcile, [{ kind: "vanished", series: `${HOST}/dead` }]);
  assert.deepEqual(
    batch.changed.map((c) => c.mailbox),
    [mailboxName(7)],
  );
  live.close();
});

test("a writer whose series is removed under it opens a new series at its next refresh, and readers follow it", async (t) => {
  // Kills: dropping the path check in the notifier's refresh (#seriesRemoved). intact() comparing
  // only that the path exists is killed by the SeriesWriter.intact test below.
  const root = dirname(journalDir(t));
  const clock = new FakeClock(Date.now());
  const s = settingsWith({ journal: { mode: "journal", registryRefreshMs: 5000 } as never });
  let n = 0;
  const pj = createProcessJournal({
    dataRoot: root,
    settings: () => s,
    clock,
    host: () => ({ ok: true, hostId: HOST, hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
    schedule: () => {},
    newSeriesId: () => `series-${++n}`,
  });
  t.after(() => pj.close());
  const change = (m: number): MailboxChange => ({
    kind: "state",
    mailbox: join(root, "mailboxes", mailboxName(m)),
  });
  pj.notices.announce(change(1));
  pj.notices.flush();
  const dir = join(root, "journal");
  const epoch = readdirSync(dir).find((e) => /^[0-9a-f]{32}$/.test(e))!;
  const batches: JournalBatch[] = [];
  pj.follower.subscribe((b) => batches.push(b));
  pj.follower.poll();
  // Removed as a sweep would remove a writer it wrongly judged dead (another PID namespace).
  rmSync(join(dir, epoch, HOST, "series-1"), { recursive: true });
  clock.advance(5000);
  assert.equal(existsSync(join(dir, "registry", HOST, "series-1.json")), false, "not rewritten");
  pj.notices.announce(change(2));
  pj.notices.flush();
  assert.ok(existsSync(join(dir, epoch, HOST, "series-2")), "a new series opened");
  pj.follower.poll();
  const batch = batches.at(-1)!;
  assert.deepEqual(batch.reconcile, [{ kind: "vanished", series: `${HOST}/series-1` }]);
  assert.deepEqual(
    batch.changed.map((c) => c.mailbox),
    [mailboxName(2)],
  );
});

test("a sweep and a writer opening a new series at once: the new series is never removed", async (t) => {
  // Pins, killing no single mutation: the fresh directory and the live lock each keep the series.
  const { dir, t0 } = setup(t);
  const release = claimProcessLock(journalSeriesLockPath(locksOf(dir), HOST, "opening"), {
    owner: { runId: RUN, hostId: HOST },
  });
  t.after(release);
  // The writer's order: lock, then directory and first segment, then the record.
  const w = openSeries(dir, "opening");
  t.after(() => w.close());
  const report = await run(dir, Date.now());
  assert.equal(report.removedSeries, 0);
  assert.ok(exists(dir, "opening"));
  void t0;
});

test("the sweep never touches the migration lock or the marker", async (t) => {
  // Pins, killing no mutation tried: the marker and the migration lock match no leftover pattern.
  const { dir, t0 } = setup(t);
  const migration = join(locksOf(dir), "journal-migration");
  mkdirSync(migration, { recursive: true });
  writeFileSync(join(migration, "x"), "{}");
  age(dir, t0);
  await run(dir, t0 + FOREIGN * 2);
  assert.ok(existsSync(join(dir, "format.json")));
  assert.ok(existsSync(join(migration, "x")));
});

test("SeriesWriter.intact is false once its segment path is gone or names another file", (t) => {
  // Kills: intact() checking only that the path exists (a restored or recreated file is another inode).
  const { dir } = setup(t);
  const seriesDir = join(dir, EPOCH, HOST, "w");
  const w = SeriesWriter.open({
    dir: seriesDir,
    epoch: EPOCH,
    host: HOST,
    series: "w",
    limits: LIMITS,
  });
  t.after(() => w.close());
  assert.equal(w.intact(), true);
  const segment = join(seriesDir, "000000000001.seg");
  const copy = `${segment}.copy`;
  nodeFs.copyFileSync(segment, copy);
  nodeFs.renameSync(copy, segment);
  assert.equal(w.intact(), false, "same name, another file");
  rmSync(seriesDir, { recursive: true });
  assert.equal(w.intact(), false, "gone");
});

// -- the process journal's sweep, concurrency, turns ----------------------------------------------

/** A process journal on `root` whose next series is `series`, with its own clock. */
function processJournal(root: string, clock: FakeClock, series: string) {
  const s = settingsWith({ journal: { mode: "journal" } as never });
  return createProcessJournal({
    dataRoot: root,
    settings: () => s,
    clock,
    host: () => ({ ok: true, hostId: HOST, hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
    schedule: () => {},
    newSeriesId: () => series,
  });
}

test("ProcessJournal.sweep keeps a live writer's series however stale its record looks, and removes it once the writer closed", async (t) => {
  // Kills: ProcessJournal.sweep passing nodeSeriesLocks another locks directory (the live writer's
  // lock is then not found, so its series goes once its record looks stale) or another host id (a
  // dead writer's lock then cannot be proven gone, so its series is kept).
  const root = dirname(journalDir(t));
  const now = Date.now();
  const writer = processJournal(root, new FakeClock(now), "w1");
  t.after(() => writer.close());
  writer.notices.announce({ kind: "state", mailbox: join(root, "mailboxes", mailboxName(1)) });
  writer.notices.flush();
  // Another session of this host sweeps a day later: the writer's record looks a day stale.
  const later = new FakeClock(now + 24 * 60 * MIN);
  (later as unknown as { sleep: () => Promise<void> }).sleep = async () => {};
  const sweeper = processJournal(root, later, "unused");
  t.after(() => sweeper.close());
  const dir = join(root, "journal");
  const epoch = readdirSync(dir).find((e) => /^[0-9a-f]{32}$/.test(e))!;
  const kept = await sweeper.sweep();
  assert.equal(kept.removedSeries, 0);
  assert.equal(kept.keptLive, 1);
  assert.ok(readdirSync(join(dir, epoch, HOST)).includes("w1"));
  writer.close();
  // As if the writer had been killed instead: its lock stays, held by a pid that is gone.
  writeSeriesLock(dir, "w1", { pid: deadPid(), runId: RUN });
  const removed = await sweeper.sweep();
  assert.equal(removed.removedSeries, 1);
  assert.equal(removed.removedLocks, 0, "the series lock is released with the removal");
  assert.ok(!readdirSync(join(dir, epoch, HOST)).includes("w1"));
  assert.equal(existsSync(journalSeriesLockPath(locksOf(dir), HOST, "w1")), false);
});

test("a series another session's sweep removes between discovery and judgement, or during the removal, is already gone: no issue", async (t) => {
  // Kills: reporting a not-found in the judgement's first look or in the removal's listing as a
  // permissions problem (two sweeps of one host at once).
  const { dir, t0 } = setup(t);
  for (const name of ["s1", "s2"]) deadSeries(dir, name, t0, HOST, false);
  const s1 = join(dir, EPOCH, HOST, "s1");
  const s2 = join(dir, EPOCH, HOST, "s2");
  let s2Lists = 0;
  const racing: SweepFs = {
    ...nodeSweepFs,
    lstat: (p) => {
      // s1: gone before the first look.
      if (p === s1 && existsSync(s1)) rmSync(s1, { recursive: true });
      return nodeSweepFs.lstat(p);
    },
    list: (p) => {
      // s2: gone after the re-check, before the removal lists it (the snapshot lists it twice).
      if (p === s2 && ++s2Lists === 3) rmSync(s2, { recursive: true });
      return nodeSweepFs.list(p);
    },
  };
  const report = await run(dir, t0 + RETENTION + 1, { fs: racing });
  assert.deepEqual(report.issues, []);
  assert.equal(existsSync(s1) || existsSync(s2), false);
});

test("this host's registry directory is never removed, even when the sweep emptied it", async (t) => {
  // Kills: dropping the guard that skips this host in the registry's empty-directory pass.
  const { dir, t0 } = setup(t);
  deadSeries(dir, "s1", t0);
  const report = await run(dir, t0 + RETENTION + 1);
  assert.equal(report.removedSeries, 1);
  assert.deepEqual(readdirSync(join(dir, "registry", HOST)), []);
});

test("the sweep takes turns of the event loop while it discovers and judges, and an abort stops it between series", async (t) => {
  // Kills: dropping the turn after each discovery listing, the turn per gcBatchSize series judged,
  // or the abort check between series.
  const { dir, t0 } = setup(t);
  for (let i = 0; i < 6; i++) deadSeries(dir, `young-${i}`, Date.now());
  const one = settingsWith({ mailbox: { gcBatchSize: 1 } as never });
  const turns: string[] = [];
  let lists = 0;
  const counting: SweepFs = {
    ...nodeSweepFs,
    list: (p) => {
      lists += 1;
      return nodeSweepFs.list(p);
    },
  };
  const now = t0 + FOREIGN * 2;
  await run(dir, Date.now(), {
    settings: () => one,
    fs: counting,
    clock: {
      now: () => Date.now(),
      sleep: async () => void turns.push(`after ${lists} lists`),
    } as never,
  });
  assert.ok(turns.length >= 6 + 2, `a turn per series judged and per listing: ${turns.length}`);
  assert.equal(
    turns[0],
    "after 3 lists",
    "the first turn comes right after the first host's listing",
  );
  // Abort: removal of the first old series, then stop.
  for (let i = 0; i < 4; i++) deadSeries(dir, `old-${i}`, t0);
  const controller = new AbortController();
  let removals = 0;
  const aborting: SweepFs = {
    ...nodeSweepFs,
    rmdir: (p) => {
      nodeSweepFs.rmdir(p);
      if (++removals === 1) controller.abort();
    },
  };
  await assert.rejects(
    sweepJournal(
      {
        journalDir: dir,
        hostId: HOST,
        settings: () => settings,
        clock: { now: () => now, sleep: async () => {} } as never,
        runId: () => randomUUID(),
        locks: nodeSeriesLocks(locksOf(dir), HOST),
        fs: aborting,
      },
      controller.signal,
    ),
    { name: "AbortError" },
  );
  const left = readdirSync(join(dir, EPOCH, HOST)).filter((n) => n.startsWith("old-"));
  assert.equal(left.length, 3, "only the series removed before the abort is gone");
});

test("a notice written into a removed series before the writer's next refresh reaches no reader and raises no reason: only the periodic reconcile scan covers it", (t) => {
  // Pins the honest claim of design 5.5 and 7.4: a wrong removal costs a gap plus, for notices
  // appended before the writer's path check, the periodic reconcile scan's bound.
  const root = dirname(journalDir(t));
  const clock = new FakeClock(Date.now());
  const s = settingsWith({ journal: { mode: "journal", registryRefreshMs: 5000 } as never });
  let n = 0;
  const pj = createProcessJournal({
    dataRoot: root,
    settings: () => s,
    clock,
    host: () => ({ ok: true, hostId: HOST, hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
    schedule: () => {},
    newSeriesId: () => `series-${++n}`,
  });
  t.after(() => pj.close());
  const change = (m: number): MailboxChange => ({
    kind: "state",
    mailbox: join(root, "mailboxes", mailboxName(m)),
  });
  pj.notices.announce(change(1));
  pj.notices.flush();
  const dir = join(root, "journal");
  const epoch = readdirSync(dir).find((e) => /^[0-9a-f]{32}$/.test(e))!;
  const batches: JournalBatch[] = [];
  pj.follower.subscribe((b) => batches.push(b));
  pj.follower.poll();
  rmSync(join(dir, epoch, HOST, "series-1"), { recursive: true });
  pj.follower.poll();
  assert.deepEqual(batches.at(-1)!.reconcile, [{ kind: "vanished", series: `${HOST}/series-1` }]);
  const seen = batches.length;
  pj.notices.announce(change(3)); // lands in the unlinked file
  pj.notices.flush();
  pj.follower.poll();
  clock.advance(5000); // the refresh finds the path gone and ends the series
  pj.notices.announce(change(4));
  pj.notices.flush();
  pj.follower.poll();
  const after = batches.slice(seen);
  const changed = after.flatMap((b) => b.changed.map((c) => c.mailbox));
  assert.ok(!changed.includes(mailboxName(3)));
  assert.deepEqual(
    after.flatMap((b) => b.reconcile),
    [],
  );
  assert.ok(changed.includes(mailboxName(4)));
});

test("a rotation that finds its series removed opens a new series and writes the notice there, with no disk-space issue", (t) => {
  // Kills: dropping the rotation's series-removed check in SeriesWriter (the rotation then reports
  // "Free disk space" and keeps appending to the unlinked file), or the notifier's retry on it.
  const root = dirname(journalDir(t));
  const clock = new FakeClock(Date.now());
  // The smallest segment that holds a header and one full notice: the second notice rotates.
  const s = settingsWith({
    journal: { mode: "journal", segmentMaxBytes: 65536, frameMaxBytes: 16384 } as never,
  });
  const warnings: string[] = [];
  let n = 0;
  const pj = createProcessJournal({
    dataRoot: root,
    settings: () => s,
    clock,
    logger: { debug() {}, info() {}, warn: (m: string) => void warnings.push(m), error() {} },
    host: () => ({ ok: true, hostId: HOST, hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
    schedule: () => {},
    newSeriesId: () => `series-${++n}`,
  });
  t.after(() => pj.close());
  const big = (m: number): MailboxChange => ({
    kind: "state",
    mailbox: join(root, "mailboxes", mailboxName(m)),
  });
  const dir = join(root, "journal");
  // Fill the first segment until the next notice must rotate.
  let m = 0;
  pj.notices.announce(big(++m));
  pj.notices.flush();
  const epoch = readdirSync(dir).find((e) => /^[0-9a-f]{32}$/.test(e))!;
  const batches: JournalBatch[] = [];
  const reader = createJournalFollower({ journalDir: dir, settings: () => s, clock });
  t.after(() => reader.close());
  reader.subscribe((b) => batches.push(b));
  reader.poll(); // baseline
  const segment = join(dir, epoch, HOST, "series-1", "000000000001.seg");
  while (nodeFs.statSync(segment).size < 65536 - 400) {
    pj.notices.announce(big(++m));
    pj.notices.flush();
  }
  rmSync(join(dir, epoch, HOST, "series-1"), { recursive: true });
  for (let i = 0; i < 4; i++) {
    pj.notices.announce(big(++m));
    pj.notices.flush();
  }
  assert.ok(existsSync(join(dir, epoch, HOST, "series-2")), "a new series opened");
  assert.ok(!warnings.some((w) => /Free disk space/.test(w)), warnings.join("\n"));
  assert.equal(pj.notices.stats().state, "open");
  reader.poll();
  assert.ok(batches.at(-1)!.changed.some((c) => c.mailbox === mailboxName(m)));
});

test("a follower skips the vanish of a series it had retired with nothing left to read, and still reports one it had not caught up with", (t) => {
  // Kills (follower): dropping the retired-and-drained condition in #dropVanished (every removal
  // then sends every follower into a reconcile scan), or skipping a retired series that was not
  // drained (one the follower last read new bytes from without an idle pass since).
  const { dir, t0 } = setup(t);
  deadSeries(dir, "done", t0);
  const behind = openSeries(dir, "behind");
  t.after(() => behind.close());
  const clock = new FakeClock(Date.now());
  const s = settingsWith({ journal: { mode: "journal" } });
  const follower = createJournalFollower({ journalDir: dir, settings: () => s, clock });
  t.after(() => follower.close());
  const batches: JournalBatch[] = [];
  follower.subscribe((b) => batches.push(b));
  follower.poll(); // baseline: both resume at their recorded end
  follower.poll(); // an idle pass: both drained
  behind.append(notice(mailboxName(2)));
  follower.poll(); // reads it: "behind" is not known to be drained until an idle pass
  clock.advance(s.journal.registryStaleMs + s.journal.registryRefreshMs);
  follower.poll(); // both quiet with no live record: retired
  for (const name of ["done", "behind"]) rmSync(join(dir, EPOCH, HOST, name), { recursive: true });
  follower.poll();
  assert.deepEqual(batches.at(-1)!.reconcile, [{ kind: "vanished", series: `${HOST}/behind` }]);
});
