// Journal migration and epoch bump against real child processes killed at each step, with a fresh
// run afterwards that must converge. The fixture blocks at a beforeStep hook, so the on-disk state
// at each kill is exact, not timing luck.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { nodeJournalFs } from "../journal/fs.ts";
import { bump, migrate, type BumpResult, type MigrationResult } from "../journal/migration.ts";
import { waitFor } from "../../test/support/wait.ts";
import { createMigrationLock, journalMigrationLockPath } from "./journal-lock.ts";

const FIXTURE = new URL("./journal-migration-child.fixture.ts", import.meta.url).pathname;
const HOST = "host-a";
const TICKET_WAIT_MS = 1000;
const RETRY_MS = 5;
const RACERS = 3;
const MIGRATE_STEPS = [1, 2, 3, 4, 5, 6];
const BUMP_STEPS = [1, 2, 3, 4, 5];
const EPOCH = /^[0-9a-f]{32}$/;

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Layout = { root: string; journalDir: string; locksDir: string };

function layout(): Layout {
  const root = mkdtempSync(join(tmpdir(), "pelegate-journal-migration-"));
  roots.push(root);
  return { root, journalDir: join(root, "journal"), locksDir: join(root, "locks") };
}

type ChildArgs = {
  mode: "migrate" | "bump";
  blockAt?: number;
  expectedEpoch?: string;
  retryMs?: number;
  ready?: string;
  gate?: string;
};

function start(l: Layout, extra: ChildArgs): { child: ChildProcess; lines: Promise<string[]> } {
  const child = spawn(
    process.execPath,
    [
      FIXTURE,
      JSON.stringify({
        journalDir: l.journalDir,
        locksDir: l.locksDir,
        hostId: HOST,
        runId: randomUUID(),
        ticketWaitMs: TICKET_WAIT_MS,
        ...extra,
      }),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  let err = "";
  child.stderr!.on("data", (chunk) => (err += chunk));
  child.stdout!.on("data", (chunk) => (out += chunk));
  const lines = new Promise<string[]>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code !== 0 && signal === null) reject(new Error(`fixture exited ${code}: ${err}`));
      else resolve(out.split("\n").filter(Boolean));
    });
  });
  return { child, lines };
}

/** Runs the fixture until it announces `reached n`, SIGKILLs it and waits until it is gone. */
async function killAt(l: Layout, extra: ChildArgs & { blockAt: number }): Promise<void> {
  const { child, lines } = start(l, extra);
  const reached = new Promise<void>((resolve, reject) => {
    let seen = "";
    child.stdout!.on("data", (chunk) => {
      seen += chunk;
      if (seen.includes(`reached ${extra.blockAt}\n`)) resolve();
    });
    child.on("close", () =>
      reject(new Error(`fixture ended before reaching step ${extra.blockAt}`)),
    );
  });
  await reached;
  child.kill("SIGKILL");
  await lines.catch(() => undefined);
  assert.ok(child.killed && child.exitCode === null, "the fixture was killed, not finished");
}

function resultOf<T>(lines: string[]): T {
  const last = lines.find((line) => line.startsWith("result "));
  assert.ok(last, `no result line in ${JSON.stringify(lines)}`);
  return JSON.parse(last.slice("result ".length)) as T;
}

/**
 * Starts `count` fixtures that each write `ready-<n>` once loaded and wait for the gate, opens the
 * gate when all are waiting (however late a loaded machine starts one) and returns their results.
 */
async function raced<T>(l: Layout, count: number, extra: ChildArgs): Promise<T[]> {
  const gateDir = mkdtempSync(join(tmpdir(), "pelegate-journal-migration-gate-"));
  roots.push(gateDir);
  const gate = join(gateDir, "go");
  const ready = Array.from({ length: count }, (_, i) => join(gateDir, `ready-${i}`));
  const runs = ready.map((file) => start(l, { ...extra, ready: file, gate }));
  const exited: string[] = [];
  for (const [i, run] of runs.entries())
    run.lines.catch((error: unknown) => exited.push(`fixture ${i}: ${String(error)}`));
  try {
    await waitFor(() => exited.length > 0 || ready.every((f) => existsSync(f)), {
      what: `all ${count} fixtures to be ready at the gate`,
    });
    assert.deepEqual(exited, [], "a fixture died before the gate opened");
  } catch (error) {
    for (const run of runs) run.child.kill("SIGKILL");
    throw error;
  }
  writeFileSync(gate, "");
  return (await Promise.all(runs.map((run) => run.lines))).map((lines) => resultOf<T>(lines));
}

const runIn = (l: Layout) => ({
  journalDir: l.journalDir,
  hostId: HOST,
  runId: randomUUID(),
  fs: nodeJournalFs,
  lock: createMigrationLock({ locksDir: l.locksDir, hostId: HOST, ticketWaitMs: TICKET_WAIT_MS }),
});

function marker(l: Layout): { state: string; epoch: string; hostId: string } {
  return JSON.parse(readFileSync(join(l.journalDir, "format.json"), "utf8"));
}

function epochDirs(l: Layout): string[] {
  return readdirSync(l.journalDir).filter((name) => name !== "format.json");
}

/** The data root holds only journal/ and locks/, and journal/ holds the marker and epoch directories. */
function assertTidy(l: Layout, epochs: number): void {
  assert.deepEqual(
    readdirSync(l.root).sort(),
    existsSync(l.locksDir) ? ["journal", "locks"] : ["journal"],
  );
  const names = readdirSync(l.journalDir);
  assert.equal(names.filter((n) => n.endsWith(".tmp")).length, 0, "no temporary file is left");
  assert.equal(epochDirs(l).length, epochs);
  if (existsSync(l.locksDir)) assert.deepEqual(readdirSync(l.locksDir), [], "the lock is released");
}

function assertConverged(l: Layout): void {
  const m = marker(l);
  assert.equal(m.state, "ready");
  assert.match(m.epoch, EPOCH);
  assert.deepEqual(epochDirs(l), [m.epoch]);
}

test("a migration killed before each step leaves the expected state, and a fresh run converges", async (t) => {
  for (const step of MIGRATE_STEPS) {
    await t.test(`killed before step ${step}`, async () => {
      const l = layout();
      await killAt(l, { mode: "migrate", blockAt: step });
      const lockHeld = existsSync(journalMigrationLockPath(l.locksDir));
      assert.equal(lockHeld, step > 1, "the lock is held from step 2 on");
      let killedEpoch: string | undefined;
      if (step < 4)
        assert.equal(existsSync(l.journalDir), false, "nothing is written before step 4");
      else {
        killedEpoch = marker(l).epoch;
        assert.equal(marker(l).state, step === 6 ? "ready" : "migrating");
        assert.deepEqual(epochDirs(l), step === 4 ? [] : [killedEpoch]);
      }

      const result = migrate(runIn(l)) as MigrationResult;
      assert.equal(result.status, "ready", JSON.stringify(result));
      assertConverged(l);
      assertTidy(l, 1);
      if (step === 6) {
        assert.equal(marker(l).epoch, killedEpoch, "a committed migration is kept");
        assert.equal((result as { migrated: boolean }).migrated, false);
      } else {
        assert.notEqual(marker(l).epoch, killedEpoch, "an uncommitted epoch is replaced");
        assert.equal((result as { migrated: boolean }).migrated, true);
      }
    });
  }
});

test("a bump killed before each step leaves the expected state, and a fresh bump converges", async (t) => {
  for (const step of BUMP_STEPS) {
    await t.test(`killed before step ${step}`, async () => {
      const l = layout();
      const first = migrate(runIn(l));
      assert.equal(first.status, "ready");
      const old = marker(l).epoch;
      await killAt(l, { mode: "bump", blockAt: step, expectedEpoch: old });
      assert.equal(marker(l).state, "ready", "a bump never passes through migrating");
      if (step < 5) assert.equal(marker(l).epoch, old, "the marker is untouched before the commit");
      else assert.notEqual(marker(l).epoch, old, "the commit point is the marker rewrite");
      assert.equal(epochDirs(l).length, step < 4 ? 1 : 2);

      const result = bump({ ...runIn(l), expectedEpoch: old }) as BumpResult;
      if (step === 5) assert.equal(result.status, "already-bumped");
      else assert.equal(result.status, "bumped", JSON.stringify(result));
      const m = marker(l);
      assert.equal(m.state, "ready");
      assert.notEqual(m.epoch, old);
      assert.ok(existsSync(join(l.journalDir, m.epoch)), "the marker names an existing directory");
      assert.ok(existsSync(join(l.journalDir, old)), "the old epoch is left for the sweep");
      assert.equal(existsSync(journalMigrationLockPath(l.locksDir)), false);
      assert.deepEqual(readdirSync(l.root).sort(), ["journal", "locks"]);
    });
  }
});

test("concurrent migrators converge to one epoch and exactly one of them migrates", async () => {
  const l = layout();
  const results = await raced<{ status: string; migrated: boolean }>(l, RACERS, {
    mode: "migrate",
    retryMs: RETRY_MS,
  });
  assert.deepEqual(
    results.map((r) => r.status),
    Array(RACERS).fill("ready"),
  );
  assert.equal(results.filter((r) => r.migrated).length, 1);
  assertConverged(l);
  assertTidy(l, 1);
});

test("concurrent bumpers with one expected epoch produce exactly one bump", async () => {
  const l = layout();
  assert.equal(migrate(runIn(l)).status, "ready");
  const old = marker(l).epoch;
  const results = await raced<{ status: string; epoch: string }>(l, RACERS, {
    mode: "bump",
    expectedEpoch: old,
    retryMs: RETRY_MS,
  });
  assert.equal(results.filter((r) => r.status === "bumped").length, 1);
  assert.equal(results.filter((r) => r.status === "already-bumped").length, RACERS - 1);
  const m = marker(l);
  assert.notEqual(m.epoch, old);
  assert.deepEqual(new Set(results.map((r) => r.epoch)), new Set([m.epoch]));
  assert.deepEqual(epochDirs(l).sort(), [old, m.epoch].sort());
});
