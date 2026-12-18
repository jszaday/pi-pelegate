import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  renameSync,
  utimesSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import test from "node:test";
import { encodeFrame, encodeJsonBody, segmentName } from "../journal/format.ts";
import { nodeJournalFs, type JournalFs } from "../journal/fs.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { LIMITS, observedFs, wrapFs } from "../../test/support/journal-fixtures.ts";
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
import { CapturingLogger } from "../../test/support/service-harness.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import type { JournalBatch } from "../ports/journal-follower.ts";
import type { JournalShadow, ObservedChange } from "../ports/journal-shadow.ts";
import { createJournalFollower } from "./journal-follower.ts";
import { journalSeriesLockPath } from "./journal-notifier.ts";
import { claimProcessLock } from "./lock.ts";
import { GAP_BUCKET_BOUNDS_US, createJournalShadow, explains } from "./journal-shadow.ts";

const GRACE = 5000;

/** Walk changes of the class the fixture's default notice (a `result` record) explains. */
const walk = (...mailboxes: string[]): ObservedChange[] =>
  mailboxes.map((mailbox) => ({ mailbox, changes: ["record:result"] }));
const REFRESH = 30000;
const DAY = 86400000;

function build(
  dir: string,
  over: {
    fs?: JournalFs;
    mode?: "scan" | "shadow";
    settings?: Parameters<typeof settingsWith>[0];
    hostId?: string;
  } = {},
) {
  const clock = new FakeClock(1700000000000);
  const logger = new CapturingLogger();
  const settings = settingsWith({
    journal: { noticeGraceMs: GRACE, registryRefreshMs: REFRESH, mode: over.mode ?? "shadow" },
    ...over.settings,
  });
  const shadow = createJournalShadow({
    journalDir: dir,
    locksDir: join(dirname(dir), "locks"),
    hostId: over.hostId ?? "owner-host",
    settings: () => settings,
    clock,
    logger,
    ...(over.fs ? { fs: over.fs } : {}),
  });
  return { shadow, clock, logger };
}

/** The first series file's path of a series, for hand-damaging it. */
const segmentPath = (dir: string, series: string, n = 1) =>
  join(dir, EPOCH, HOST, series, segmentName(n));

test("a series created after the reader started is read from byte 0", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const { shadow } = build(dir);
  t.after(() => shadow.close());
  shadow.poll(); // the baseline: no series yet
  const writer = openSeries(dir, "s1");
  writer.append(notice(mailboxName(1)));
  shadow.observe(walk(mailboxName(1)));
  shadow.poll();
  const stats = shadow.stats();
  assert.equal(stats.matched, 1, "the notice written before the first read of the series is seen");
  assert.equal(stats.seriesCreated, 1);
  assert.equal(stats.seriesSeen, 1);
});

test("a series that existed at the first poll is history: its old notices are not compared", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const old = openSeries(dir, "old");
  for (let n = 1; n <= 3; n++) old.append(notice(mailboxName(n)));
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  clock.advance(GRACE * 3);
  const stats = shadow.stats();
  assert.equal(stats.seriesSeen, 1);
  assert.equal(stats.seriesCreated, 0);
  assert.equal(stats.noticeOnly, 0, "history is skipped, not replayed as notice-only");
  old.append(notice(mailboxName(4)));
  shadow.observe(walk(mailboxName(4)));
  shadow.poll();
  assert.equal(shadow.stats().matched, 1, "what the old series writes after the baseline is news");
});

test("a journal that appears after the shadow started is read from byte 0", (t) => {
  const dir = journalDir(t);
  const { shadow } = build(dir);
  t.after(() => shadow.close());
  shadow.poll(); // no marker: inert
  writeMarker(dir);
  openSeries(dir, "s1").append(notice(mailboxName(1)));
  shadow.observe(walk(mailboxName(1)));
  shadow.poll();
  assert.equal(shadow.stats().matched, 1);
  assert.equal(shadow.stats().seriesCreated, 1);
});

test("a walk change nobody announced counts as unannounced after the grace window", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "other");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  shadow.observe(walk(mailboxName(1)));
  clock.advance(GRACE - 1);
  assert.equal(shadow.stats().unannounced, 0, "still inside the grace window");
  assert.equal(shadow.stats().pending, 1);
  clock.advance(GRACE);
  assert.equal(shadow.stats().unannounced, 1);
  assert.equal(shadow.stats().unattributed, 0);
  assert.equal(shadow.stats().pending, 0);
});

test("a notice that arrives inside the grace window still matches", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  shadow.observe(walk(mailboxName(1)));
  clock.advance(GRACE - 1);
  w.append(notice(mailboxName(1)));
  shadow.poll();
  clock.advance(GRACE * 3);
  assert.equal(shadow.stats().matched, 1);
  assert.equal(shadow.stats().unannounced, 0);
});

test("drops reported by a live registry make the same miss unattributed", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "other");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  writeRegistry(dir, "other", { refreshedAt: clock.now(), dropped: 2 });
  shadow.observe(walk(mailboxName(1)));
  clock.advance(GRACE * 2);
  assert.equal(shadow.stats().unattributed, 1);
  assert.equal(shadow.stats().unannounced, 0, "a dropped notice explains the miss");
});

test("a registry in state failing explains a miss even with no drops counted", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "other");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  writeRegistry(dir, "other", { refreshedAt: clock.now(), dropped: 0, state: "failing" });
  shadow.observe(walk(mailboxName(1)));
  clock.advance(GRACE * 2);
  assert.equal(shadow.stats().unattributed, 1);
  assert.equal(shadow.stats().unannounced, 0, "a failing writer is not an older build");
});

test("a registry that is stale, or reports no drops, does not excuse a miss", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "dead");
  openSeries(dir, "fine");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  const staleMs = settingsWith().journal.registryStaleMs;
  writeRegistry(dir, "dead", { refreshedAt: clock.now() - staleMs - 1, dropped: 9 });
  writeRegistry(dir, "fine", { refreshedAt: clock.now(), dropped: 0 });
  writeRegistry(dir, "stale-failing", {
    refreshedAt: clock.now() - staleMs - 1,
    dropped: 0,
    state: "failing",
  });
  shadow.observe(walk(mailboxName(1)));
  clock.advance(GRACE * 2);
  assert.equal(shadow.stats().unannounced, 1);
  assert.equal(shadow.stats().unattributed, 0);
});

// -- a writer proven dead (#291) -----------------------------------------------------------------

const RUN = "0b7c3f9e-4d2a-4c1b-9e8f-1a2b3c4d5e6f";
const OTHER_RUN = "5f4e3d2c-1b0a-4f9e-8d7c-6b5a4f3e2d1c";

/** A pid no process has: a child that already exited (reuse within the test is not a concern). */
function deadPid(): number {
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(pid, "spawned a short-lived process");
  return pid;
}

/** A series lock as the writer's claim leaves it, hand-written so its owner can be any pid. */
function writeSeriesLock(
  dir: string,
  series: string,
  owner: { pid: number; runId: string; linuxBirth?: { bootId: string; startTicks: string } },
  host = HOST,
): void {
  const id = randomUUID();
  const lock = journalSeriesLockPath(join(dirname(dir), "locks"), host, series);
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
}

/** One miss on a fresh mailbox, settled; the counters after it. */
function miss(shadow: JournalShadow, clock: FakeClock, n: number) {
  shadow.observe(walk(mailboxName(n)));
  clock.advance(GRACE * 2);
  return shadow.stats();
}

test("a live record of this host whose series lock proves its writer dead explains a miss, until it goes stale (#291)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1");
  const { shadow, clock } = build(dir, { hostId: HOST });
  t.after(() => shadow.close());
  shadow.poll();
  const pid = deadPid();
  writeRegistry(dir, "s1", { refreshedAt: clock.now(), dropped: 0, runId: RUN, pid });
  writeSeriesLock(dir, "s1", { pid, runId: RUN });
  let stats = miss(shadow, clock, 1);
  assert.equal(stats.unattributed, 1, "a lost queue is not an older build");
  assert.equal(stats.unannounced, 0);
  clock.advance(settingsWith().journal.registryStaleMs);
  stats = miss(shadow, clock, 2);
  assert.equal(stats.unannounced, 1, "a stale record explains nothing, however its writer ended");
  assert.equal(stats.unattributed, 1);
});

test(
  "a reused pid is not taken for the writer: the lock's birth record proves the writer dead (#291)",
  {
    skip: process.platform === "linux" ? false : "the birth record exists only on Linux",
  },
  (t) => {
    const dir = journalDir(t);
    writeMarker(dir);
    openSeries(dir, "s1");
    const { shadow, clock } = build(dir, { hostId: HOST });
    t.after(() => shadow.close());
    shadow.poll();
    // The writer's pid now belongs to a live process (this one), born after the writer was.
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    writeRegistry(dir, "s1", {
      refreshedAt: clock.now(),
      dropped: 0,
      runId: RUN,
      pid: process.pid,
    });
    writeSeriesLock(dir, "s1", {
      pid: process.pid,
      runId: RUN,
      linuxBirth: { bootId, startTicks: "1" },
    });
    const stats = miss(shadow, clock, 1);
    assert.equal(stats.unattributed, 1, "the live process with the writer's pid is not the writer");
    assert.equal(stats.unannounced, 0);
  },
);

test("a writer whose series lock is held by its live process is not dead: the miss is unannounced (#291)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1");
  const { shadow, clock } = build(dir, { hostId: HOST });
  t.after(() => shadow.close());
  shadow.poll();
  writeRegistry(dir, "s1", { refreshedAt: clock.now(), dropped: 0, runId: RUN, pid: process.pid });
  // The real claim, by this live process, with its real birth record.
  const release = claimProcessLock(journalSeriesLockPath(join(dirname(dir), "locks"), HOST, "s1"), {
    owner: { runId: RUN, hostId: HOST },
  });
  t.after(release);
  const stats = miss(shadow, clock, 1);
  assert.equal(stats.unannounced, 1);
  assert.equal(stats.unattributed, 0);
});

for (const [name, setup] of [
  [
    "a lock of another run",
    (dir: string, now: number) => {
      const pid = deadPid();
      writeRegistry(dir, "s1", { refreshedAt: now, dropped: 0, runId: RUN, pid });
      writeSeriesLock(dir, "s1", { pid, runId: OTHER_RUN });
    },
  ],
  [
    "a lock of another pid",
    (dir: string, now: number) => {
      writeRegistry(dir, "s1", { refreshedAt: now, dropped: 0, runId: RUN, pid: deadPid() });
      writeSeriesLock(dir, "s1", { pid: deadPid(), runId: RUN });
    },
  ],
  [
    "no lock",
    (dir: string, now: number) => {
      writeRegistry(dir, "s1", { refreshedAt: now, dropped: 0, runId: RUN, pid: deadPid() });
    },
  ],
  [
    "a series that is not one path segment",
    (dir: string, now: number) => {
      // Its lock path would resolve to a dead writer's lock directly under the locks directory.
      const pid = deadPid();
      writeRegistry(dir, "s1", {
        refreshedAt: now,
        dropped: 0,
        runId: RUN,
        pid,
        seriesField: "s1/../../dead",
      });
      writeSeriesLock(dir, "dead", { pid, runId: RUN });
      const lock = journalSeriesLockPath(join(dirname(dir), "locks"), HOST, "dead");
      renameSync(lock, join(dirname(dir), "dead"));
    },
  ],
  [
    "a lock that cannot be verified (a live pid with no birth record)",
    (dir: string, now: number) => {
      // On Linux the lock code reports it unverifiable; elsewhere the live pid reads as alive.
      writeRegistry(dir, "s1", { refreshedAt: now, dropped: 0, runId: RUN, pid: process.pid });
      writeSeriesLock(dir, "s1", { pid: process.pid, runId: RUN });
    },
  ],
  [
    "a lock whose name matches but which is recorded for another host",
    (dir: string, now: number) => {
      // Host "host-a-x" with series "s1" and host "host-a" with series "x-s1" name one lock.
      const pid = deadPid();
      writeRegistry(dir, "s1", { refreshedAt: now, dropped: 0, runId: RUN, pid }, `${HOST}-x`);
      writeSeriesLock(dir, "x-s1", { pid, runId: RUN });
    },
  ],
  [
    "another host's record",
    (dir: string, now: number) => {
      const pid = deadPid();
      writeRegistry(dir, "s1", { refreshedAt: now, dropped: 0, runId: RUN, pid }, "host-b");
      writeSeriesLock(dir, "s1", { pid, runId: RUN }, "host-b");
    },
  ],
] as const) {
  test(`${name} proves no writer dead: the miss is unannounced (#291)`, (t) => {
    const dir = journalDir(t);
    writeMarker(dir);
    openSeries(dir, "s1");
    const { shadow, clock } = build(dir, { hostId: HOST });
    t.after(() => shadow.close());
    shadow.poll();
    setup(dir, clock.now());
    const stats = miss(shadow, clock, 1);
    assert.equal(stats.unannounced, 1, JSON.stringify(stats));
    assert.equal(stats.unattributed, 0);
  });
}

test("a record refreshed after its writer was proven dead is never trusted again (#291, #40)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1");
  const { shadow, clock } = build(dir, { hostId: HOST });
  t.after(() => shadow.close());
  shadow.poll();
  // A live writer in another PID namespace under this host id: its pid looks dead from here.
  const pid = deadPid();
  writeSeriesLock(dir, "s1", { pid, runId: RUN });
  writeRegistry(dir, "s1", { refreshedAt: clock.now(), dropped: 0, runId: RUN, pid });
  assert.equal(miss(shadow, clock, 1).unattributed, 1, "the first proof stands");
  writeRegistry(dir, "s1", { refreshedAt: clock.now(), dropped: 0, runId: RUN, pid });
  let stats = miss(shadow, clock, 2);
  assert.equal(
    stats.unannounced,
    1,
    "a dead writer cannot refresh its record: the proof was wrong",
  );
  stats = miss(shadow, clock, 3);
  assert.equal(stats.unannounced, 2, "and the record is not proven dead again");
  assert.equal(stats.unattributed, 1);
});

test("a record gone from the registry is forgotten: a new record of the same name is judged afresh (#291)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1");
  const { shadow, clock } = build(dir, { hostId: HOST });
  t.after(() => shadow.close());
  shadow.poll();
  const pid = deadPid();
  writeSeriesLock(dir, "s1", { pid, runId: RUN });
  writeRegistry(dir, "s1", { refreshedAt: clock.now(), dropped: 0, runId: RUN, pid });
  assert.equal(miss(shadow, clock, 1).unattributed, 1, "proven dead");
  rmSync(join(dir, "registry", HOST, "s1.json"));
  assert.equal(miss(shadow, clock, 2).unannounced, 1, "no record, nothing explains");
  writeRegistry(dir, "s1", { refreshedAt: clock.now(), dropped: 0, runId: RUN, pid });
  const stats = miss(shadow, clock, 3);
  assert.equal(stats.unattributed, 2, "its proof was not remembered, so nothing refutes it");
  assert.equal(stats.unannounced, 1);
});

test("a registry listing that fails forgets no refutation (#291)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1");
  let failing = false;
  const fs = wrapFs({
    list: (path) => {
      if (failing && path === join(dir, "registry", HOST))
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return nodeJournalFs.list(path);
    },
  });
  const { shadow, clock } = build(dir, { hostId: HOST, fs });
  t.after(() => shadow.close());
  shadow.poll();
  const pid = deadPid();
  writeSeriesLock(dir, "s1", { pid, runId: RUN });
  writeRegistry(dir, "s1", { refreshedAt: clock.now(), dropped: 0, runId: RUN, pid });
  assert.equal(miss(shadow, clock, 1).unattributed, 1, "proven dead");
  failing = true;
  assert.equal(miss(shadow, clock, 2).unannounced, 1, "nothing listed, nothing explains");
  failing = false;
  writeRegistry(dir, "s1", { refreshedAt: clock.now(), dropped: 0, runId: RUN, pid });
  const stats = miss(shadow, clock, 3);
  assert.equal(stats.unannounced, 2, "the refresh still refutes the proof made before the failure");
  assert.equal(stats.unattributed, 1);
});

test("a gap seen near a miss makes it unattributed", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  w.append(notice(mailboxName(1)));
  w.append(notice(mailboxName(2)));
  w.append(notice(mailboxName(3)));
  // Damage the middle of the file: a corrupt run between two valid frames is a gap.
  const file = segmentPath(dir, "s1");
  const bytes = readFileSync(file);
  const at = Math.floor(bytes.length / 2);
  writeFileSync(
    file,
    Buffer.concat([bytes.subarray(0, at), Buffer.from("garbage!!"), bytes.subarray(at)]),
  );
  shadow.observe(walk(mailboxName(9)));
  shadow.poll();
  assert.ok(shadow.stats().gaps >= 1);
  clock.advance(GRACE * 2);
  assert.equal(shadow.stats().unattributed, 1);
  assert.equal(shadow.stats().unannounced, 0);
});

test("a torn tail that later completes is counted as completed, not as a gap", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { shadow } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  w.append(notice(mailboxName(1)));
  const frame = encodeFrame(encodeJsonBody(notice(mailboxName(2))), LIMITS.frameMaxBytes);
  const file = segmentPath(dir, "s1");
  appendFileSync(file, frame.subarray(0, frame.length - 5));
  shadow.observe(walk(mailboxName(1), mailboxName(2)));
  shadow.poll();
  shadow.poll(); // still torn, still waiting (tailReopenAttempts not spent)
  assert.equal(shadow.stats().gaps, 0);
  assert.equal(shadow.stats().tornCompleted, 0);
  appendFileSync(file, frame.subarray(frame.length - 5));
  shadow.poll();
  const stats = shadow.stats();
  assert.equal(stats.tornCompleted, 1);
  assert.equal(stats.gaps, 0);
  assert.equal(stats.matched, 2, "both notices arrived, the torn one once complete");
});

test("a torn tail that never completes becomes a gap, not a completion", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { shadow } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  w.append(notice(mailboxName(1)));
  const frame = encodeFrame(encodeJsonBody(notice(mailboxName(2))), LIMITS.frameMaxBytes);
  appendFileSync(segmentPath(dir, "s1"), frame.subarray(0, frame.length - 5));
  const attempts = settingsWith().journal.tailReopenAttempts;
  for (let i = 0; i <= attempts; i++) shadow.poll();
  assert.equal(shadow.stats().gaps, 1);
  assert.equal(shadow.stats().tornCompleted, 0);
});

test("a rotation in the middle of reading loses no notice", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  const total = 150; // far past one 4096-byte test segment
  for (let n = 1; n <= total; n++) {
    w.append(notice(mailboxName(n)));
    shadow.observe(walk(mailboxName(n)));
    if (n % 7 === 0) shadow.poll();
  }
  shadow.poll();
  assert.ok(w.segment > 1, "the writer rotated");
  clock.advance(GRACE * 3);
  const stats = shadow.stats();
  assert.equal(stats.matched, total);
  assert.equal(stats.unannounced + stats.unattributed + stats.noticeOnly, 0);
  assert.equal(stats.gaps, 0);
});

test("a notice nobody's walk reported counts as notice-only once, and a coalesced trailer does not", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  w.append(notice(mailboxName(1))); // another session's mailbox
  w.append(notice(mailboxName(2))); // the walk coalesced two writes of this one
  shadow.poll();
  shadow.observe(walk(mailboxName(2)));
  w.append(notice(mailboxName(2)));
  shadow.poll();
  clock.advance(GRACE * 3);
  const stats = shadow.stats();
  assert.equal(stats.matched, 1);
  assert.equal(stats.noticeOnly, 1);
});

test("an epoch change counts a gap and reads the new epoch from byte 0", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1");
  const { shadow } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  const next = "fedcba9876543210fedcba9876543210";
  writeMarker(dir, next);
  openSeries(dir, "s2", next).append(notice(mailboxName(1)));
  shadow.observe(walk(mailboxName(1)));
  shadow.poll();
  const stats = shadow.stats();
  assert.equal(stats.gaps, 1);
  assert.equal(stats.matched, 1);
});

test("a series whose directory disappears is counted as removed", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1");
  const { shadow } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  rmSync(join(dir, EPOCH, HOST, "s1"), { recursive: true });
  shadow.poll();
  assert.equal(shadow.stats().seriesRemoved, 1);
  assert.equal(shadow.stats().seriesSeen, 1);
});

test("the rename-to-notice gap histogram follows the notices' gapUs", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { shadow } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  const bounds = GAP_BUCKET_BOUNDS_US;
  w.append(notice(mailboxName(1), { gapUs: 0 }));
  w.append(notice(mailboxName(2), { gapUs: bounds[1]! }));
  w.append(notice(mailboxName(3), { gapUs: bounds.at(-1)! + 1 }));
  w.append(notice(mailboxName(4))); // no gap field: not counted
  shadow.poll();
  const { boundsUs, counts } = shadow.stats().gapHistogram;
  assert.deepEqual(boundsUs, bounds);
  assert.equal(counts.length, bounds.length + 1);
  assert.equal(counts[0], 1);
  assert.equal(counts[1], 1);
  assert.equal(counts.at(-1), 1);
  assert.equal(
    counts.reduce((a, b) => a + b, 0),
    3,
  );
});

test("scan mode is inert: no file is read or written and nothing is compared", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1").append(notice(mailboxName(1)));
  const calls: string[] = [];
  const spy = wrapFs({
    readFile: (p) => (calls.push(p), nodeJournalFs.readFile(p)),
    list: (p) => (calls.push(p), nodeJournalFs.list(p)),
    writeFileAtomic: (p, d) => (calls.push(p), nodeJournalFs.writeFileAtomic(p, d)),
  });
  const { shadow, clock } = build(dir, { mode: "scan", fs: spy });
  shadow.observe(walk(mailboxName(1)));
  shadow.poll();
  clock.advance(GRACE * 3);
  shadow.close();
  assert.deepEqual(calls, []);
  assert.equal(shadow.stats().unannounced, 0);
  assert.equal(readdirSync(dir).includes("stats"), false, "no stats directory in scan mode");
});

test("no journal at all: nothing is created and nothing is counted", (t) => {
  const dir = journalDir(t);
  const { shadow, clock } = build(dir);
  shadow.observe(walk(mailboxName(1)));
  clock.advance(GRACE * 3);
  shadow.close();
  assert.equal(existsSync(dir), false);
  assert.equal(shadow.stats().unannounced, 0);
});

test("the stats file is written every registry refresh and at close, and one summary is logged", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1").append(notice(mailboxName(1)));
  const { shadow, clock, logger } = build(dir);
  shadow.poll();
  const statsDir = join(dir, "stats", "owner-host");
  assert.equal(existsSync(statsDir), false, "not before the first refresh");
  clock.advance(REFRESH);
  const [file] = readdirSync(statsDir);
  assert.ok(file?.endsWith(".json"));
  const first = JSON.parse(readFileSync(join(statsDir, file!), "utf8"));
  assert.equal(first.host, "owner-host");
  assert.equal(first.stats.seriesSeen, 1);
  shadow.observe(walk(mailboxName(7)));
  shadow.close();
  const last = JSON.parse(readFileSync(join(statsDir, file!), "utf8"));
  assert.equal(last.stats.pending, 1, "the close writes the final counters");
  assert.equal(readdirSync(statsDir).length, 1, "one file per shadow, replaced in place");
  assert.equal(
    readdirSync(statsDir).some((n) => n.includes(".tmp")),
    false,
  );
  const summaries = logger.at("info").filter((l) => l.message.includes("summary"));
  assert.equal(summaries.length, 1);
  shadow.close();
  assert.equal(logger.at("info").filter((l) => l.message.includes("summary")).length, 1);
  assert.equal(clock.pending, 0, "close cancels its timers");
});

test("the first stats write prunes this host's stale stats files once, and keeps fresh ones and other hosts' (#270)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1").append(notice(mailboxName(1)));
  // A retention of two days, away from the seven-day default, the one-hour minimum and
  // journal.registryStaleMs, with files on either side of it, so the test fails if the shadow
  // prunes by any other value than the setting.
  const retention = 2 * DAY;
  const { shadow, clock } = build(dir, {
    settings: {
      journal: {
        noticeGraceMs: GRACE,
        registryRefreshMs: REFRESH,
        mode: "shadow",
        statsRetentionMs: retention,
      },
    },
  });
  t.after(() => shadow.close());
  assert.notEqual(retention, settingsWith().journal.statsRetentionMs);
  const now = clock.now();
  const stale = (host: string, id: string, at: number) => {
    const hostDir = join(dir, "stats", host);
    mkdirSync(hostDir, { recursive: true });
    const path = join(hostDir, `${id}.json`);
    writeFileSync(path, JSON.stringify({ version: 1, host, id, updatedAt: at, stats: {} }));
    utimesSync(path, at / 1000, at / 1000);
    return path;
  };
  const old = now - retention - DAY; // three days: past the setting, short of the default
  const dead = stale("owner-host", "1-0a0b0c0d", old);
  const fresh = stale("owner-host", "2-0a0b0c0d", now - retention + DAY); // one day: inside it
  const otherHost = stale("other-host", "3-0a0b0c0d", old);
  shadow.poll();
  clock.advance(REFRESH);
  assert.equal(existsSync(dead), false, "this host's stale file is removed");
  assert.ok(existsSync(fresh), "a recently rewritten file is kept");
  assert.ok(existsSync(otherHost), "another host's file is never touched");
  assert.equal(
    readdirSync(join(dir, "stats", "owner-host")).length,
    2,
    "the fresh one and our own",
  );
  const later = stale("owner-host", "4-0a0b0c0d", old);
  clock.advance(REFRESH);
  assert.ok(existsSync(later), "one pass per shadow: the next owner's first write prunes it");
});

test("a corrupt or unreadable journal never throws and is reported once", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  w.append(notice(mailboxName(1)));
  writeFileSync(segmentPath(dir, "s1"), Buffer.from("not a journal segment at all, just bytes"));
  mkdirSync(join(dir, EPOCH, HOST, "s2"), { recursive: true });
  writeFileSync(segmentPath(dir, "s2"), Buffer.alloc(64, 0xff));
  const boom: JournalFs = wrapFs({
    statSize: (p) => {
      if (p.includes("s2"))
        throw Object.assign(new Error("EIO: input/output error"), { code: "EIO" });
      return nodeJournalFs.statSize(p);
    },
    list: (p) => {
      if (p.endsWith(HOST))
        throw Object.assign(new Error("EIO: input/output error"), { code: "EIO" });
      return nodeJournalFs.list(p);
    },
  });
  const { shadow, clock, logger } = build(dir, { fs: boom });
  assert.doesNotThrow(() => {
    shadow.observe(walk(mailboxName(1)));
    for (let i = 0; i < 5; i++) shadow.poll();
    clock.advance(GRACE * 3);
    shadow.close();
  });
  const warns = logger.at("warn");
  assert.equal(warns.length, 1, "the same failure is logged once, not once per pass");
  assert.match(warns[0]!.message, /journal\.mode to scan/);
  // The real file system with the same damaged files: a gap is counted, nothing throws.
  const { shadow: real } = build(dir);
  assert.doesNotThrow(() => {
    real.poll();
    real.poll();
    real.close();
  });
});

test("a marker that cannot be read (EIO) never throws and is reported once", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const broken = wrapFs({
    readFile: () => {
      throw Object.assign(new Error("EIO: input/output error"), { code: "EIO" });
    },
  });
  const { shadow, logger } = build(dir, { fs: broken });
  assert.doesNotThrow(() => {
    for (let i = 0; i < 4; i++) shadow.poll();
    shadow.close();
  });
  assert.equal(logger.at("warn").length, 1);
});

test("a damaged series header is counted once, not once per pass", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const { shadow } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  mkdirSync(join(dir, EPOCH, HOST, "bad"), { recursive: true });
  writeFileSync(segmentPath(dir, "bad"), Buffer.alloc(64, 0xff));
  for (let i = 0; i < 8; i++) shadow.poll();
  assert.ok(shadow.stats().gaps <= 1, `gaps stayed bounded: ${shadow.stats().gaps}`);
});

test("a throwing logger cannot make the shadow throw", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const throwing = wrapFs({
    readFile: () => {
      throw new Error("EIO");
    },
  });
  const { shadow, logger } = build(dir, { fs: throwing });
  for (const level of ["debug", "info", "warn", "error"] as const)
    logger[level] = () => {
      throw new Error("logger broke");
    };
  assert.doesNotThrow(() => {
    shadow.observe(walk(mailboxName(1)));
    shadow.poll();
    shadow.close();
  });
});

const _types: JournalShadow | undefined = undefined;
void _types;

/** Every file-system call a shadow made during `during`, by name. */
function callsDuring(
  dir: string,
  during: (
    shadow: JournalShadow,
    clock: FakeClock,
    count: { reset(): void; names(): string[] },
  ) => void,
  mode: "shadow" = "shadow",
) {
  let names: string[] = [];
  const fs = observedFs((name) => names.push(name));
  const { shadow, clock } = build(dir, { fs, mode });
  try {
    during(shadow, clock, { reset: () => (names = []), names: () => names });
  } finally {
    shadow.close();
  }
}

function seriesWithNotice(dir: string, count: number) {
  for (let n = 0; n < count; n++) openSeries(dir, `s${n}`).append(notice(mailboxName(n + 1)));
}

test("an idle pass over series with nothing new makes no open, read or listing of a series", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  seriesWithNotice(dir, 10);
  let seen: string[] = [];
  callsDuring(dir, (shadow, _clock, calls) => {
    shadow.poll(); // the baseline
    calls.reset();
    shadow.poll();
    seen = [...calls.names()];
  });
  for (const name of ["openRead", "read", "openAppend", "createFile"])
    assert.equal(
      seen.filter((n) => n === name).length,
      0,
      `${name} calls in an idle pass: ${seen.join(",")}`,
    );
});

test("an idle pass costs the same number of calls for 5 retired series as for 50", (t) => {
  const stale = settingsWith().journal.registryStaleMs;
  const measure = (count: number): number => {
    const dir = journalDir(t);
    writeMarker(dir);
    seriesWithNotice(dir, count);
    let total = -1;
    callsDuring(dir, (shadow, clock, calls) => {
      shadow.poll();
      clock.advance(stale + REFRESH); // no registry record and nothing new for longer than registryStaleMs
      shadow.poll();
      calls.reset();
      shadow.poll();
      total = [...calls.names()].length;
    });
    return total;
  };
  const few = measure(5);
  const many = measure(50);
  assert.equal(
    many,
    few,
    `calls per idle pass grew with the series count: 5 -> ${few}, 50 -> ${many}`,
  );
});

test("a retired series that writes again is read within one registry refresh", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "sleeper");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  clock.advance(settingsWith().journal.registryStaleMs + REFRESH);
  shadow.poll(); // retired by now
  writeRegistry(dir, "sleeper", { refreshedAt: clock.now(), dropped: 0 });
  w.append(notice(mailboxName(1)));
  clock.advance(REFRESH); // the next registry read finds the series live again, and its pass reads the notice
  assert.equal(shadow.stats().noticeOnly + shadow.stats().matched, 0, "not yet compared");
  shadow.observe(walk(mailboxName(1)));
  assert.equal(shadow.stats().matched, 1, "the notice was already read when the walk reported it");
});

test("an idle pass costs exactly 3 file-system calls at 5 and at 50 retired series", (t) => {
  // The marker read, the epoch listing and the host listing; a retired series costs nothing.
  const stale = settingsWith().journal.registryStaleMs;
  for (const count of [5, 50]) {
    const dir = journalDir(t);
    writeMarker(dir);
    seriesWithNotice(dir, count);
    callsDuring(dir, (shadow, clock, calls) => {
      shadow.poll();
      clock.advance(stale + REFRESH);
      shadow.poll();
      calls.reset();
      shadow.poll();
      assert.deepEqual(calls.names(), ["readFile", "list", "list"], `${count} series`);
    });
  }
});

test("two notices of one mailbox in one poll are still compared one by one", (t) => {
  // The follower coalesces a poll by mailbox; the shadow must count as when it read each notice.
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  shadow.observe(walk(mailboxName(1)));
  w.append(notice(mailboxName(1)));
  w.append(notice(mailboxName(1)));
  shadow.poll(); // the first notice matches the walk change, the second waits unclaimed
  shadow.observe(walk(mailboxName(1))); // the walk's next change claims it
  clock.advance(GRACE * 3);
  const stats = shadow.stats();
  assert.equal(stats.matched, 2);
  assert.equal(stats.unannounced + stats.unattributed + stats.noticeOnly + stats.pending, 0);
});

test("on the process's follower the shadow compares batches another caller polled, and leaves it open at close", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const clock = new FakeClock(1700000000000);
  const settings = settingsWith({
    journal: { noticeGraceMs: GRACE, registryRefreshMs: REFRESH, mode: "shadow" },
  });
  const follower = createJournalFollower({ journalDir: dir, settings: () => settings, clock });
  t.after(() => follower.close());
  const other: JournalBatch[] = [];
  follower.subscribe((b) => other.push(b));
  const shadow = createJournalShadow({
    journalDir: dir,
    locksDir: join(dirname(dir), "locks"),
    hostId: "owner-host",
    settings: () => settings,
    clock,
    follower,
  });
  shadow.poll(); // the baseline, through the shared follower
  shadow.observe(walk(mailboxName(1)));
  w.append(notice(mailboxName(1)));
  follower.poll(); // another consumer's poll
  assert.equal(shadow.stats().matched, 1, "the shadow received the batch it did not ask for");
  assert.equal(other.length, 2, "and so did the other subscriber, for the shadow's poll too");
  shadow.close();
  w.append(notice(mailboxName(2)));
  follower.poll();
  assert.deepEqual(
    other.at(-1)?.changed.map((c) => c.mailbox),
    [mailboxName(2)],
    "the shared follower outlives the shadow",
  );
  assert.equal(
    shadow.stats().noticeOnly + shadow.stats().matched,
    1,
    "a closed shadow counts nothing",
  );
});

test("the owner's own processed notice does not explain a record an older-build child added (#289)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const owner = openSeries(dir, "owner");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  const box = mailboxName(1);
  // The child (no journal) appended a message; the owner delivered it and marked it processed.
  shadow.observe([{ mailbox: box, changes: ["record:to-owner"] }]);
  owner.append(notice(box, { kind: "processed", recordKind: undefined, seq: undefined }));
  shadow.observe([{ mailbox: box, changes: ["processed"] }]);
  shadow.poll();
  clock.advance(GRACE * 3);
  shadow.poll();
  const stats = shadow.stats();
  assert.equal(stats.matched, 1, "the processed mark is the owner's own, announced");
  assert.equal(stats.unannounced, 1, "the child's record had no notice of its kind");
  assert.equal(stats.unattributed + stats.noticeOnly + stats.pending, 0);
});

test("an announcing child and the owner's own processed marks and steer count nothing unannounced (#289)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const owner = openSeries(dir, "owner");
  const child = openSeries(dir, "child");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  const box = mailboxName(1);
  child.append(notice(box, { kind: "record", recordKind: "to-owner" }));
  shadow.observe([{ mailbox: box, changes: ["record:to-owner"] }]);
  shadow.poll();
  // The walk saw the processed mark before its notice was read, and the steer after it.
  shadow.observe([{ mailbox: box, changes: ["processed"] }]);
  owner.append(notice(box, { kind: "processed", recordKind: undefined, seq: undefined }));
  owner.append(notice(box, { kind: "record", recordKind: "to-child" }));
  shadow.poll();
  shadow.observe([{ mailbox: box, changes: ["record:to-child"] }]);
  child.append(notice(box, { kind: "processed", recordKind: undefined, seq: undefined }));
  child.append(notice(box, { kind: "state", recordKind: undefined, seq: undefined }));
  shadow.observe([{ mailbox: box, changes: ["processed", "state"] }]);
  shadow.poll();
  clock.advance(GRACE * 3);
  shadow.poll();
  const stats = shadow.stats();
  assert.equal(stats.matched, 5);
  assert.equal(stats.unannounced + stats.unattributed + stats.noticeOnly + stats.pending, 0);
});

test("a notice explains only the changes its kind could have made", () => {
  const yes: [string, string][] = [
    ["state", "state"],
    ["processed", "processed"],
    ["record:to-owner", "record:to-owner"],
    ["record", "record:to-owner"],
    ["deleted:to-child", "deleted:to-child"],
    ["reset", "processed"],
    ["removed", "record:to-owner"],
    ["unknown", "state"],
    ["later-kind", "deleted:to-child"],
    ["created", "other"],
    ["processed", "other"],
    ["state", "a-later-change"],
  ];
  const no: [string, string][] = [
    ["processed", "record:to-owner"],
    ["state", "processed"],
    ["record:to-child", "record:to-owner"],
    ["record:to-owner", "deleted:to-owner"],
    ["created", "state"],
    ["deleted:to-owner", "record:to-owner"],
  ];
  for (const [n, c] of yes) assert.equal(explains(n, c), true, `${n} explains ${c}`);
  for (const [n, c] of no) assert.equal(explains(n, c), false, `${n} does not explain ${c}`);
});

test("a walk change with nothing in it is ignored", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  shadow.observe([{ mailbox: mailboxName(1), changes: [] }]);
  // Had the empty change counted as the walk seeing the mailbox, this notice would trail it.
  w.append(notice(mailboxName(1)));
  shadow.poll();
  clock.advance(GRACE * 3);
  shadow.poll();
  const stats = shadow.stats();
  assert.equal(stats.unannounced + stats.matched + stats.pending, 0);
  assert.equal(stats.noticeOnly, 1, "the walk reported nothing for the mailbox");
});

// An `other` change (a mailbox the walk found, a change it cannot classify) is explained by any
// notice, but it does not use the notice up: the same write may be the walk's next, specific change.
for (const order of ["walk first", "notice first"] as const) {
  test(`an \`other\` change does not use up the notice a later specific change needs (${order})`, (t) => {
    const dir = journalDir(t);
    writeMarker(dir);
    const w = openSeries(dir, "s1");
    const { shadow, clock } = build(dir);
    t.after(() => shadow.close());
    shadow.poll();
    const box = mailboxName(1);
    if (order === "walk first") shadow.observe([{ mailbox: box, changes: ["other"] }]);
    w.append(notice(box, { kind: "state", recordKind: undefined, seq: undefined }));
    shadow.poll();
    if (order === "notice first") shadow.observe([{ mailbox: box, changes: ["other"] }]);
    shadow.observe([{ mailbox: box, changes: ["state"] }]);
    clock.advance(GRACE * 3);
    shadow.poll();
    const stats = shadow.stats();
    assert.equal(stats.matched, 2, JSON.stringify(stats));
    assert.equal(stats.unannounced + stats.unattributed + stats.noticeOnly + stats.pending, 0);
  });
}

test("one walk change claims every waiting notice that explains it, so none is left for a later miss", (t) => {
  // The walk coalesces: one `state` change may stand for a reset and a state write. Both notices
  // are used, so a second `state` change nobody announced is still a miss.
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  const box = mailboxName(1);
  w.append(notice(box, { kind: "reset", recordKind: undefined, seq: undefined }));
  w.append(notice(box, { kind: "state", recordKind: undefined, seq: undefined }));
  shadow.poll();
  shadow.observe([{ mailbox: box, changes: ["state"] }]);
  shadow.observe([{ mailbox: box, changes: ["state"] }]);
  clock.advance(GRACE * 3);
  shadow.poll();
  const stats = shadow.stats();
  assert.equal(stats.matched, 1, JSON.stringify(stats));
  assert.equal(stats.unannounced, 1, JSON.stringify(stats));
  assert.equal(stats.unattributed + stats.noticeOnly + stats.pending, 0);
});

test("a notice only an `other` change used is not notice-only: it trails what the walk saw", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { shadow, clock } = build(dir);
  t.after(() => shadow.close());
  shadow.poll();
  shadow.observe([{ mailbox: mailboxName(1), changes: ["other"] }]);
  w.append(notice(mailboxName(1), { kind: "state", recordKind: undefined, seq: undefined }));
  shadow.poll();
  clock.advance(GRACE * 3);
  shadow.poll();
  const stats = shadow.stats();
  assert.equal(stats.matched, 1, JSON.stringify(stats));
  assert.equal(stats.unannounced + stats.unattributed + stats.noticeOnly + stats.pending, 0);
});

test("a poll that fails part-way settles nothing: a pending change waits for a complete poll", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1");
  openSeries(dir, "s2");
  let broken = true;
  // As in the follower's part-way test: a failure outside any one series (reading the settings
  // that open a series) fails the pass part-way. One unreadable series no longer does (#309).
  const base = settingsWith({
    journal: { noticeGraceMs: GRACE, registryRefreshMs: REFRESH, mode: "shadow" },
  });
  const journal = { ...base.journal };
  Object.defineProperty(journal, "tailReopenAttempts", {
    get: () => {
      if (broken) throw new Error("settings unavailable");
      return base.journal.tailReopenAttempts;
    },
  });
  const settings = { ...base, journal };
  const clock = new FakeClock(1700000000000);
  const shadow = createJournalShadow({
    journalDir: dir,
    locksDir: join(dirname(dir), "locks"),
    hostId: "owner-host",
    settings: () => settings,
    clock,
    logger: new CapturingLogger(),
  });
  t.after(() => shadow.close());
  shadow.observe(walk(mailboxName(1)));
  clock.advance(GRACE * 3); // every timer poll in here fails part-way
  shadow.poll();
  assert.equal(shadow.stats().pending, 1, "an incomplete poll may not have read its notice yet");
  assert.equal(shadow.stats().unannounced + shadow.stats().unattributed, 0);
  broken = false;
  shadow.poll();
  assert.equal(shadow.stats().pending, 0, "the first complete poll settles it");
  assert.equal(shadow.stats().unannounced, 1);
});
