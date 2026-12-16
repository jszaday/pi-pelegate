import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { FileSweepLease } from "./sweep-lease.ts";

const INTERVAL = 3_600_000;
let dir: string;
let clock: FakeClock;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pelegate-lease-"));
  clock = new FakeClock(1_700_000_000_000);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const lease = () => new FileSweepLease({ locksDir: dir, clock });
const stampPath = () => join(dir, "retention-sweep.json");

test("the first session sweeps and a second one skips the same interval, naming who swept", async () => {
  let runs = 0;
  const first = await lease().run(INTERVAL, async () => ++runs);
  assert.deepEqual(first, { ran: true, value: 1 });
  clock.advance(INTERVAL / 2 - 1);
  const second = await lease().run(INTERVAL, async () => ++runs);
  assert.equal(second.ran, false);
  assert.match(
    (second as { reason: string }).reason,
    /swept this data root at .*less than half an interval ago/,
  );
  assert.equal((second as { problem: boolean }).problem, false);
  assert.equal(runs, 1);
  clock.advance(1);
  assert.deepEqual(await lease().run(INTERVAL, async () => ++runs), { ran: true, value: 2 });
});

test("a sweep completed by another session between the first check and the claim is not repeated", async () => {
  // The stamp lands after this session read it (absent) and before it holds the lock.
  let ticks = 0;
  const racing = Object.create(clock) as FakeClock;
  Object.assign(racing, {
    now: () => {
      if (++ticks === 1)
        writeFileSync(
          stampPath(),
          JSON.stringify({
            startedAt: clock.now(),
            completedAt: clock.now(),
            pid: 1,
            runId: "peer",
          }),
        );
      return clock.now();
    },
  });
  let runs = 0;
  const outcome = await new FileSweepLease({ locksDir: dir, clock: racing }).run(
    INTERVAL,
    async () => ++runs,
  );
  assert.equal(outcome.ran, false);
  assert.equal(runs, 0);
  assert.equal(existsSync(join(dir, "retention-sweep")), false, "the lock was released");
});

test("a lease that cannot be released after a finished sweep still reports the sweep as run, with the cause", async () => {
  const outcome = await lease().run(INTERVAL, async () => {
    // Another entry in the lock directory makes its ownership unverifiable at release.
    writeFileSync(join(dir, "retention-sweep", "intruder"), "x");
    return "swept";
  });
  assert.equal(outcome.ran, true);
  assert.equal((outcome as { value: string }).value, "swept");
  assert.match((outcome as { releaseFailure?: string }).releaseFailure ?? "", /\S/);
  assert.equal(existsSync(stampPath()), true, "the stamp of the finished sweep stands");
});

test("a skip after the second stamp check that cannot release the lease reports the cause", async () => {
  // The stamp lands after the first check and before the claim; the intruder makes the release fail.
  let ticks = 0;
  const racing = Object.create(clock) as FakeClock;
  Object.assign(racing, {
    now: () => {
      if (++ticks === 1) {
        writeFileSync(
          stampPath(),
          JSON.stringify({
            startedAt: clock.now(),
            completedAt: clock.now(),
            pid: 1,
            runId: "peer",
          }),
        );
      }
      if (ticks === 2) writeFileSync(join(dir, "retention-sweep", "intruder"), "x");
      return clock.now();
    },
  });
  const outcome = await new FileSweepLease({ locksDir: dir, clock: racing }).run(
    INTERVAL,
    async () => "never",
  );
  assert.equal(outcome.ran, false);
  assert.match((outcome as { releaseFailure?: string }).releaseFailure ?? "", /\S/);
});

test("a sweep that throws is reported as thrown even when the lease cannot be released either", async () => {
  await assert.rejects(
    lease().run(INTERVAL, async () => {
      writeFileSync(join(dir, "retention-sweep", "intruder"), "x");
      throw new Error("disk went away");
    }),
    /disk went away/,
  );
});

test("a lone session's next tick, one interval after the tick that started its sweep, is not skipped", async () => {
  let runs = 0;
  // The tick fires at t0; the sweep starts a little later, as the stamp records.
  clock.advance(500);
  await lease().run(INTERVAL, async () => ++runs);
  // The next tick comes INTERVAL after t0, which is 500 ms before INTERVAL after the stamp's start.
  clock.advance(INTERVAL - 500);
  assert.equal((await lease().run(INTERVAL, async () => ++runs)).ran, true);
  assert.equal(runs, 2);
});

test("a session skips while another one is sweeping, and the lease is released afterwards", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const sweeping = lease().run(INTERVAL, () => held);
  const other = await lease().run(INTERVAL, async () => "never");
  assert.equal(other.ran, false);
  assert.match(
    (other as { reason: string }).reason,
    new RegExp(`session pid ${process.pid}.*is running the retention sweep`),
  );
  release();
  assert.equal((await sweeping).ran, true);
  assert.equal(existsSync(join(dir, "retention-sweep", "..", "retention-sweep.json")), true);
  // Released: once the interval has passed another sweep can take it.
  clock.advance(INTERVAL);
  assert.equal((await lease().run(INTERVAL, async () => "again")).ran, true);
});

test("a failed sweep writes no stamp and frees the lease, so the next tick retries", async () => {
  await assert.rejects(
    lease().run(INTERVAL, async () => {
      throw new Error("disk went away");
    }),
    /disk went away/,
  );
  assert.equal(existsSync(stampPath()), false);
  assert.deepEqual(await lease().run(INTERVAL, async () => "ok"), { ran: true, value: "ok" });
});

test("a lock whose holder is gone is taken over after its death is proved", async (t) => {
  if (process.platform !== "linux") return t.skip("start-time identity is Linux-only");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
  const id = randomUUID();
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  mkdirSync(join(dir, "retention-sweep"), { mode: 0o700 });
  writeFileSync(
    join(dir, "retention-sweep", `${dead}-${id}`),
    JSON.stringify({ pid: dead, id, linuxBirth: { bootId, startTicks: "1" } }),
  );
  assert.deepEqual(await lease().run(INTERVAL, async () => "taken over"), {
    ran: true,
    value: "taken over",
  });
});

test("a lock whose record cannot be verified is never replaced: skip with cause and action", async () => {
  mkdirSync(join(dir, "retention-sweep"), { mode: 0o700 });
  writeFileSync(join(dir, "retention-sweep", "garbage"), "not a claim");
  const outcome = await lease().run(INTERVAL, async () => "never");
  assert.equal(outcome.ran, false);
  const { reason, problem } = outcome as { reason: string; problem: boolean };
  assert.equal(problem, true);
  assert.match(reason, /cannot be verified.*remove that directory by hand/);
  assert.equal(
    existsSync(join(dir, "retention-sweep", "garbage")),
    true,
    "the record is left alone",
  );
});

test("a damaged or future stamp proves nothing: the sweep runs and rewrites it", async () => {
  writeFileSync(stampPath(), "{ not json");
  assert.equal((await lease().run(INTERVAL, async () => 1)).ran, true);
  assert.equal(JSON.parse(readFileSync(stampPath(), "utf8")).startedAt, clock.now());
  writeFileSync(
    stampPath(),
    JSON.stringify({ startedAt: clock.now() + 10 * INTERVAL, completedAt: 0, pid: 1, runId: "x" }),
  );
  assert.equal((await lease().run(INTERVAL, async () => 2)).ran, true, "stamp from the future");
});

test("a live holder past one interval is reported as a problem, not displaced", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const sweeping = lease().run(INTERVAL, () => held);
  // The lock directory's mtime is file-system time: age it past one real interval.
  const aged = new Date(Date.now() - 2 * INTERVAL);
  utimesSync(join(dir, "retention-sweep"), aged, aged);
  const outcome = await lease().run(INTERVAL, async () => "never");
  assert.equal(outcome.ran, false);
  assert.equal((outcome as { problem: boolean }).problem, true);
  assert.match(
    (outcome as { reason: string }).reason,
    /still alive.*does not take the lease from a live holder/,
  );
  release();
  await sweeping;
});
