// What explains a missing notice (#281). The shadow's rule (`explainsMiss`) moved here from the
// shadow unchanged and is covered by the shadow's tests, the death proof (#291) included; these
// cover where the alert's rule (`writerFailedOrDied`) differs from it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { journalDir, writeRegistry, HOST } from "../../test/support/journal-series-fixtures.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { wrapFs } from "../../test/support/journal-fixtures.ts";
import { nodeJournalFs } from "../journal/fs.ts";
import { RegistryAttribution } from "./journal-attribution.ts";
import { journalSeriesLockPath } from "./journal-notifier.ts";
import { claimProcessLock } from "./lock.ts";

function setup(t: test.TestContext) {
  const dir = journalDir(t);
  const settings = settingsWith();
  const attribution = new RegistryAttribution({
    journalDir: dir,
    locksDir: join(dirname(dir), "locks"),
    hostId: HOST,
    settings: () => settings,
  });
  return { dir, settings, attribution };
}

const AT = 1_700_000_000_000;

// The #281 review: the drop count is cumulative for a writer's life, so one old drop would excuse
// every later miss. Mutation: writerFailedOrDied reading drops as explainsMiss does. Fails below.
test("a writer's reported drops excuse no miss for the alert; they still do for the shadow", (t) => {
  const { dir, attribution } = setup(t);
  writeRegistry(dir, "busy", { refreshedAt: AT, dropped: 1, pid: 31 }, "host-b");
  assert.equal(attribution.writerFailedOrDied(AT), false);
  assert.equal(attribution.explainsMiss(AT), true, "the shadow's cumulative rule");
});

// Mutation: the failing state not read. Fails below.
test("a failing writer excuses a miss", (t) => {
  const { dir, attribution } = setup(t);
  writeRegistry(dir, "failing", { refreshedAt: AT, dropped: 0, state: "failing" }, "host-b");
  assert.equal(attribution.writerFailedOrDied(AT), true);
});

// A change made early in a reconcile interval is judged up to an interval and a grace later, so a
// record counts when it was fresh at the interval's start. Mutation: freshness judged at the
// latest record time or without a bound (the stale record counts). Fails below.
test("a record counts when it was fresh at the start of the interval, or later", (t) => {
  const { dir, settings, attribution } = setup(t);
  const { registryStaleMs } = settings.journal;
  writeRegistry(dir, "edge", { refreshedAt: AT - registryStaleMs, dropped: 0, state: "failing" });
  assert.equal(attribution.writerFailedOrDied(AT), true, "fresh at the interval's start");
  writeRegistry(dir, "edge", {
    refreshedAt: AT - registryStaleMs - 1,
    dropped: 0,
    state: "failing",
  });
  assert.equal(attribution.writerFailedOrDied(AT), false, "stale already then");
  writeRegistry(dir, "edge", { refreshedAt: AT + 1, dropped: 0, state: "failing" });
  assert.equal(attribution.writerFailedOrDied(AT), true, "refreshed since");
});

// The death proof as the alert reads it: a record fresh at the interval's start whose series lock
// names a process that is gone. Mutation: the death proof skipped for the alert. Fails below.
test("a writer of this host proven dead by its series lock excuses a miss", (t) => {
  const { dir, attribution } = setup(t);
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(pid, "spawned a short-lived process");
  const runId = randomUUID();
  writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId, pid });
  assert.equal(attribution.writerFailedOrDied(AT), false, "no lock: no proof");
  const id = randomUUID();
  const lock = journalSeriesLockPath(join(dirname(dir), "locks"), HOST, "s1");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, `${pid}-${id}`), JSON.stringify({ pid, id, runId, hostId: HOST }));
  assert.equal(attribution.writerFailedOrDied(AT), true);
});

test("an absent registry reads as nothing, and nothing throws", (t) => {
  const settings = settingsWith();
  const attribution = new RegistryAttribution({
    journalDir: join(journalDir(t), "missing"),
    locksDir: "/nonexistent/locks",
    hostId: HOST,
    settings: () => settings,
  });
  assert.equal(attribution.explainsMiss(0), false);
  assert.equal(attribution.writerFailedOrDied(0), false);
});

// -- a writer proven dead (#291) -----------------------------------------------------------------
// The death proof's cases, as the alert's rule reads them. A record is fresh at AT throughout, so
// only the proof decides.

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

test("a record of this host proven dead excuses a miss only while it was fresh (#291)", (t) => {
  const { dir, settings, attribution } = setup(t);
  const pid = deadPid();
  writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId: RUN, pid });
  writeSeriesLock(dir, "s1", { pid, runId: RUN });
  assert.equal(attribution.writerFailedOrDied(AT), true, "a lost queue is not an older build");
  const later = AT + settings.journal.registryStaleMs + 1;
  assert.equal(
    attribution.writerFailedOrDied(later),
    false,
    "a stale record explains nothing, however its writer ended",
  );
});

test(
  "a reused pid is not taken for the writer: the lock's birth record proves the writer dead (#291)",
  { skip: process.platform === "linux" ? false : "the birth record exists only on Linux" },
  (t) => {
    const { dir, attribution } = setup(t);
    // The writer's pid now belongs to a live process (this one), born after the writer was.
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId: RUN, pid: process.pid });
    writeSeriesLock(dir, "s1", {
      pid: process.pid,
      runId: RUN,
      linuxBirth: { bootId, startTicks: "1" },
    });
    assert.equal(
      attribution.writerFailedOrDied(AT),
      true,
      "the live process with the writer's pid is not the writer",
    );
  },
);

test("a writer whose series lock is held by its live process is not dead (#291)", (t) => {
  const { dir, attribution } = setup(t);
  writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId: RUN, pid: process.pid });
  // The real claim, by this live process, with its real birth record.
  const release = claimProcessLock(journalSeriesLockPath(join(dirname(dir), "locks"), HOST, "s1"), {
    owner: { runId: RUN, hostId: HOST },
  });
  t.after(release);
  assert.equal(attribution.writerFailedOrDied(AT), false);
});

for (const [name, arrange] of [
  [
    "a lock of another run",
    (dir: string) => {
      const pid = deadPid();
      writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId: RUN, pid });
      writeSeriesLock(dir, "s1", { pid, runId: OTHER_RUN });
    },
  ],
  [
    "a lock of another pid",
    (dir: string) => {
      writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId: RUN, pid: deadPid() });
      writeSeriesLock(dir, "s1", { pid: deadPid(), runId: RUN });
    },
  ],
  [
    "no lock",
    (dir: string) => {
      writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId: RUN, pid: deadPid() });
    },
  ],
  [
    "a series that is not one path segment",
    (dir: string) => {
      // Its lock path would resolve to a dead writer's lock directly under the locks directory.
      const pid = deadPid();
      writeRegistry(dir, "s1", {
        refreshedAt: AT,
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
    (dir: string) => {
      // On Linux the lock code reports it unverifiable; elsewhere the live pid reads as alive.
      writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId: RUN, pid: process.pid });
      writeSeriesLock(dir, "s1", { pid: process.pid, runId: RUN });
    },
  ],
  [
    "a lock whose name matches but which is recorded for another host",
    (dir: string) => {
      // Host "host-a-x" with series "s1" and host "host-a" with series "x-s1" name one lock.
      const pid = deadPid();
      writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId: RUN, pid }, `${HOST}-x`);
      writeSeriesLock(dir, "x-s1", { pid, runId: RUN });
    },
  ],
  [
    "another host's record",
    (dir: string) => {
      const pid = deadPid();
      writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId: RUN, pid }, "host-b");
      writeSeriesLock(dir, "s1", { pid, runId: RUN }, "host-b");
    },
  ],
] as const) {
  test(`${name} proves no writer dead (#291)`, (t) => {
    const { dir, attribution } = setup(t);
    arrange(dir);
    assert.equal(attribution.writerFailedOrDied(AT), false);
  });
}

test("a record refreshed after its writer was proven dead is never trusted again (#291, #40)", (t) => {
  const { dir, attribution } = setup(t);
  // A live writer in another PID namespace under this host id: its pid looks dead from here.
  const pid = deadPid();
  writeSeriesLock(dir, "s1", { pid, runId: RUN });
  writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId: RUN, pid });
  assert.equal(attribution.writerFailedOrDied(AT), true, "the first proof stands");
  writeRegistry(dir, "s1", { refreshedAt: AT + 1, dropped: 0, runId: RUN, pid });
  assert.equal(
    attribution.writerFailedOrDied(AT + 1),
    false,
    "a dead writer cannot refresh its record: the proof was wrong",
  );
  assert.equal(attribution.writerFailedOrDied(AT + 1), false, "and it is not proven dead again");
});

test("a record gone from the registry is forgotten: a new record of the same name is judged afresh (#291)", (t) => {
  const { dir, attribution } = setup(t);
  const pid = deadPid();
  writeSeriesLock(dir, "s1", { pid, runId: RUN });
  writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId: RUN, pid });
  assert.equal(attribution.writerFailedOrDied(AT), true, "proven dead");
  rmSync(join(dir, "registry", HOST, "s1.json"));
  assert.equal(attribution.writerFailedOrDied(AT), false, "no record, nothing explains");
  writeRegistry(dir, "s1", { refreshedAt: AT + 1, dropped: 0, runId: RUN, pid });
  assert.equal(
    attribution.writerFailedOrDied(AT + 1),
    true,
    "its proof was not remembered, so nothing refutes it",
  );
});

test("a registry listing that fails forgets no refutation (#291)", (t) => {
  const dir = journalDir(t);
  const settings = settingsWith();
  let failing = false;
  const fs = wrapFs({
    list: (path) => {
      if (failing && path === join(dir, "registry", HOST))
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return nodeJournalFs.list(path);
    },
  });
  const attribution = new RegistryAttribution({
    journalDir: dir,
    locksDir: join(dirname(dir), "locks"),
    hostId: HOST,
    settings: () => settings,
    fs,
  });
  const pid = deadPid();
  writeSeriesLock(dir, "s1", { pid, runId: RUN });
  writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId: RUN, pid });
  assert.equal(attribution.writerFailedOrDied(AT), true, "proven dead");
  failing = true;
  assert.equal(attribution.writerFailedOrDied(AT), false, "nothing listed, nothing explains");
  failing = false;
  writeRegistry(dir, "s1", { refreshedAt: AT + 1, dropped: 0, runId: RUN, pid });
  assert.equal(
    attribution.writerFailedOrDied(AT + 1),
    false,
    "the refresh still refutes the proof made before the failure",
  );
});
