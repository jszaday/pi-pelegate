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
} from "../../test/support/journal-shadow-fixtures.ts";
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
const FOREIGN = 7 * 24 * 60 * MIN; // journal.foreignSeriesRetentionMs default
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
  // Kills: dropping the window check (`old`), removing the record before the segments is not
  // observable here, so the order is in the crash test below.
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
  // Kills: using the record alone as the age (a series with no record would go at once), and
  // dropping the newest-file time from the snapshot.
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
  // Kills: dropping the registry-staleness condition for this host. The stale age is set above the
  // retention here, so the segments' window alone would let the series go.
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
  // Kills: claiming the lock without reading the holder first and ignoring `busy` (the live claim
  // is refused by the lock code too, so the mutation must drop both checks), or treating
  // `live: undefined` as dead.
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
  // Kills: judging the writer by kill(pid, 0) on the record's pid instead of the lock code, and
  // treating an unverifiable lock as dead.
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
  // Kills: dropping the re-check under the lock (`after.record !== before.record`).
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
  // Kills: claiming leftover locks without checking the holder is dead.
  const { dir, t0 } = setup(t);
  const release = claimProcessLock(journalSeriesLockPath(locksOf(dir), HOST, "opening"), {
    owner: { runId: RUN, hostId: HOST },
  });
  t.after(release);
  const report = await run(dir, t0 + FOREIGN * 2);
  assert.equal(report.removedLocks, 0);
  assert.ok(existsSync(journalSeriesLockPath(locksOf(dir), HOST, "opening")));
});

// -- other hosts --------------------------------------------------------------------------------

test("a foreign series ages out only after journal.foreignSeriesRetentionMs, and its lock is never touched", async (t) => {
  // Kills: using this host's window for another host's series, and claiming another host's lock.
  const { dir, t0 } = setup(t);
  deadSeries(dir, "f1", t0, OTHER);
  const lock = writeSeriesLock(dir, "f1", { pid: deadPid(), runId: RUN }, OTHER);
  const withinWeek = await run(dir, t0 + FOREIGN);
  assert.equal(
    withinWeek.removedSeries,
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

test("a foreign record refreshed within the window keeps its series, however old the segments", async (t) => {
  // Kills: dropping the record from the foreign judgement.
  const { dir, t0 } = setup(t);
  deadSeries(dir, "f1", t0, OTHER);
  const now = t0 + FOREIGN * 2;
  writeRegistry(dir, "f1", { refreshedAt: now - FOREIGN, dropped: 0, runId: RUN }, OTHER);
  const report = await run(dir, now);
  assert.equal(report.removedSeries, 0);
  assert.ok(exists(dir, "f1", OTHER));
});

test("a foreign series directory just created (no segment, no record yet) is not removed", async (t) => {
  // Kills: leaving the directories' own mtimes out of the snapshot.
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
    settings: () => settingsWith({ journal: { mode: "shadow" } }),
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
  // Kills: dropping the path check in the notifier's refresh (#seriesRemoved), or SeriesWriter.intact
  // comparing only that the path exists.
  const root = dirname(journalDir(t));
  const clock = new FakeClock(Date.now());
  const s = settingsWith({ journal: { mode: "shadow", registryRefreshMs: 5000 } as never });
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
  // Kills: removing a series whose directory is fresh but whose record is not written yet.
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
  // Kills: a sweep that treats the journal directory's own files as leftovers.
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
