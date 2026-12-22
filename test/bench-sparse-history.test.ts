// Smoke checks of the journal-sparse-poll bench scenario (#275) and of the bench world both sparse
// scenarios share; journal-sparse-watch's are in files of their own
// (test/support/bench-sparse.ts lists them and says why). The journal smoke shard
// (test/bench-smoke-journal.test.ts) leaves the two scenarios to these files, which run them in
// this tree's own mode (journal, the only one since #320) and assert what they measure: every
// write discovered with a latency and the owner's counters per tick (the journal's own checks, the
// alert about an agent writing without a journal included, are
// test/bench-sparse-history-journal.test.ts's). Also the parts of
// the bench world a wrong run would not show: the owner's counters exclude the writers' work (the
// meter itself, and a window in which the owner has nothing to write), a message is found only by
// its own marker, a state write is discovered once its usage or a higher one is shown, the count of
// undiscovered writes is live, latency stays within the poll schedule, a mode or an owner side method
// the tree lacks is skipped, and bad parameters are refused. The grid over tree sizes is
// scripts/bench/sparse-history-report.ts's job.
//
// CPU budget (#375): each bench child costs about 1 s of CPU at smoke size (it loads the production
// modules; the scenario runs on a fake clock and waits on no real time) against the suite's 10 s
// per-test timeout, so a test runs one child at a time, never two at once.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULTS as SETTINGS } from "../packages/pelegate/src/settings/schema.ts";
import type { Counters } from "../scripts/bench/counters.ts";
import {
  messageMarker,
  missingMethods,
  openSparseWorld,
  OwnerMeter,
  PARAMS_ENV,
  sparseParams,
  summarize,
  takeMentioned,
  takeShown,
} from "../scripts/bench/sparse-history-world.ts";
import { repo, runSparse, TOTAL_COUNTER } from "./support/bench-sparse.ts";

// A state-only workload: an owner message would be marked processed by the owner, a write of its
// own.
const STATE_ONLY = { messageEveryMs: 1_000_000_000 };

test("journal-sparse-poll: every write discovered, latency within the poll schedule", async () => {
  const run = await runSparse("journal-sparse-poll", {});

  // Both kinds of write made, every one found, with its latency; the owner's metadata calls
  // counted per tick.
  assert.ok(run.units > 0);
  const written = run.info.written!;
  assert.ok(written.state > 0 && written.record > 0, JSON.stringify(written));
  assert.equal(run.info.latencyMs.state.n, written.state);
  assert.equal(run.info.latencyMs.record.n, written.record);
  assert.deepEqual(run.info.missed, { state: 0, record: 0 });
  // Latency is the follower's poll schedule in owner time: above 0, and at most a backed-off poll
  // plus the status reload's coalescing (a record is handed over before any coalescing).
  const bound = SETTINGS.mailbox.watchFallbackPollMaxMs + SETTINGS.ui.statusReloadCoalesceMs;
  for (const kind of ["state", "record"] as const) {
    const l = run.info.latencyMs[kind];
    assert.ok((l.p50 ?? 0) > 0 && (l.max ?? Infinity) <= bound, `${kind}: ${JSON.stringify(l)}`);
  }
  for (const name of ["metaOps", "readdirSync", "statSync"])
    assert.ok((run.counters[name] ?? 0) > 0, `${name} counted`);
  // Totals that are not work per tick stay out of the counters, which run.ts divides and judges.
  for (const name of Object.keys(run.counters))
    assert.doesNotMatch(name, TOTAL_COUNTER, `${name} is a total, not work per unit`);
});

test("journal-sparse-poll: undiscovered writes are counted live, the owner's work alone", async () => {
  const quiet = await runSparse("journal-sparse-poll", { active: 2, ...STATE_ONLY });

  // When the window closes, the writes of its last moments are not yet discovered: the count of
  // undiscovered writes is live, so the settle's zero in the "every write discovered" test is a
  // finding, not a constant. The follower finds a write within one base poll, so a backlog needs a
  // write in the window's last poll interval: the state-only run has one at its seeded offsets, and
  // the fake clock repeats it.
  const backlog = quiet.info.pendingAtWindowEnd!;
  assert.deepEqual(quiet.info.missed, { state: 0, record: 0 });
  assert.ok(backlog.state + backlog.record > 0, JSON.stringify(backlog));
  // Totals that are not work per tick stay out of the counters, which run.ts divides and judges.
  for (const name of Object.keys(quiet.counters))
    assert.doesNotMatch(name, TOTAL_COUNTER, `${name} is a total, not work per unit`);

  // The writers' work is not the owner's: with state writes only, the owner writes nothing back
  // in the window (no message to mark processed), so no write-side call may show, though the
  // active agents wrote state files throughout the window.
  assert.ok(quiet.info.written!.state > 0 && quiet.info.written!.record === 0);
  for (const name of [
    "writeSync",
    "writeFileSync",
    "renameSync",
    "fsyncSync",
    "mkdirSync",
    "unlinkSync",
    "linkSync",
  ])
    assert.equal(quiet.counters[name], undefined, `the owner made ${name} calls`);
});

test("a mode this tree lacks is skipped, never run as another mode; by default the tree's own", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-bench-sparse-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const counters = { add() {}, snapshot: () => ({}), reset() {}, wrapMethod: () => false };
  const open = (mode?: string) =>
    openSparseWorld(
      { tree: repo, counters, tmpDir: dir },
      { ...sparseParams(true), ...(mode === undefined ? {} : { mode }) },
      { fakeClock: true },
    );
  for (const mode of ["scan", "not-a-mode"]) {
    const world = await open(mode);
    assert.ok("skipped" in world, `${mode} skipped`);
    assert.match(world.skipped, new RegExp(`journal only .*#320.* no mode "${mode}"`));
  }
  const world = await open();
  assert.ok(!("skipped" in world), "the tree's own mode runs");
  assert.equal(world.p.mode, "journal");
  await world.stop();
});

test("an owner side without a method the bench world drives is named, all of its gaps at once", () => {
  const method = () => undefined;
  const coalescer = { deliver: method, stop: method };
  const status = { all: method, noteMailboxChange: method, onChange: method, status: method };
  const side = { start: method, stopServices: method, coalescer, status };
  assert.deepEqual(missingMethods(side), []);
  // v0.3.0's status tracker (#396): openSparseWorld skips on it instead of throwing.
  const { noteMailboxChange: _, ...older } = status;
  assert.deepEqual(missingMethods({ ...side, status: older }), ["status.noteMailboxChange"]);
  assert.deepEqual(missingMethods({ ...side, coalescer: undefined, status: older }), [
    "coalescer.deliver",
    "coalescer.stop",
    "status.noteMailboxChange",
  ]);
});

test("latency percentiles are nearest-rank", () => {
  assert.deepEqual(summarize([]), {
    n: 0,
    p50: undefined,
    p90: undefined,
    p99: undefined,
    max: undefined,
  });
  const s = summarize([5, 1, 4, 2, 3, 6, 7, 8, 9, 10]);
  assert.deepEqual(s, { n: 10, p50: 5, p90: 9, p99: 10, max: 10 });
});

/** Counters kept in memory, as installCounters() keeps them, without touching node:fs. */
function memoryCounters(): Counters & { values: Record<string, number> } {
  const values: Record<string, number> = {};
  return {
    values,
    add(name: string, n = 1) {
      values[name] = (values[name] ?? 0) + n;
    },
    snapshot: () => ({ ...values }),
    reset() {
      for (const k of Object.keys(values)) delete values[k];
    },
    wrapMethod: () => false,
  } as Counters & { values: Record<string, number> };
}

test("the owner's counters leave out what the writers do inside excluded, sync or async", async () => {
  const counters = memoryCounters();
  const meter = new OwnerMeter(counters);
  counters.add("statSync", 2);
  const mark = meter.mark();
  counters.add("statSync");
  meter.excludedSync(() => {
    counters.add("statSync", 10);
    counters.add("writeSync", 3);
    // Nested exclusion is counted once.
    meter.excludedSync(() => counters.add("writeSync", 4));
  });
  await meter.excluded(async () => {
    counters.add("openSync", 5);
    await Promise.resolve();
    counters.add("openSync", 6);
  });
  counters.add("openSync");
  assert.deepEqual(meter.since(mark), { statSync: 1, openSync: 1 });
  // A later mark starts from what was excluded by then, so earlier exclusions do not go negative.
  const later = meter.mark();
  counters.add("writeSync");
  assert.deepEqual(meter.since(later), { writeSync: 1 });
});

test("bad parameters are refused with the parameter, the value and what to give instead", (t) => {
  const given = process.env[PARAMS_ENV];
  t.after(() => {
    if (given === undefined) delete process.env[PARAMS_ENV];
    else process.env[PARAMS_ENV] = given;
  });
  const refuse = (params: Record<string, unknown>, pattern: RegExp) => {
    process.env[PARAMS_ENV] = JSON.stringify(params);
    assert.throws(() => sparseParams(true), pattern);
  };
  for (const key of ["messageEveryMs", "stateEveryMs", "tickMs", "windowMs"]) {
    refuse({ [key]: 0 }, new RegExp(`${key} must be a number of milliseconds above 0, got 0`));
    refuse({ [key]: -5 }, new RegExp(`${key} must be .* got -5.*leave ${key} out`));
    refuse({ [key]: "1000" }, new RegExp(`${key} must be .* got "1000"`));
  }
  refuse({ idle: 1.5 }, /idle must be a whole number >= 0, got 1.5/);
  refuse({ warmupMs: -1 }, /warmupMs must be a number of milliseconds >= 0, got -1/);
  process.env[PARAMS_ENV] = JSON.stringify({ messageEveryMs: 1000, tickMs: 250 });
  assert.equal(sparseParams(true).tickMs, 250);
  // The workload's timing is fixed in the scenario, never read from a tree's settings.
  delete process.env[PARAMS_ENV];
  const p = sparseParams(false);
  assert.deepEqual([p.tickMs, p.warmupMs, p.stateEveryMs], [1000, 10_000, 2000]);
});

test("a message is found only by its own marker, so an undiscovered one stays missed", () => {
  // Messages 1 and 10 to 19 are waiting; the owner delivers 10 to 19 only. Message 1 must stay
  // waiting (and count as missed at the end), not be taken for one whose marker contains its own.
  const waiting = new Map<string, number>();
  for (const n of [1, ...Array.from({ length: 10 }, (_, i) => 10 + i)])
    waiting.set(messageMarker(n), n);
  const delivered = Array.from({ length: 10 }, (_, i) => `note ${messageMarker(10 + i)}`).join(
    "\n",
  );
  assert.deepEqual(
    takeMentioned(delivered, waiting).sort((a, b) => a - b),
    Array.from({ length: 10 }, (_, i) => 10 + i),
  );
  assert.deepEqual([...waiting.values()], [1]);
  assert.deepEqual(takeMentioned(`note ${messageMarker(1)}`, waiting), [1]);
  assert.equal(waiting.size, 0);
});

test("a state write is shown once the status view shows its usage or a higher one", () => {
  const waits = [{ usage: 1 }, { usage: 2 }, { usage: 3 }];
  assert.deepEqual(takeShown(0, waits), []);
  // Usage 2 shown: writes 1 (superseded) and 2 are discovered, 3 still waits.
  assert.deepEqual(takeShown(2, waits), [{ usage: 1 }, { usage: 2 }]);
  assert.deepEqual(waits, [{ usage: 3 }]);
  assert.deepEqual(takeShown(5, waits), [{ usage: 3 }]);
  assert.deepEqual(waits, []);
});
