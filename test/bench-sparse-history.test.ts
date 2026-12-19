// Smoke checks of the journal-sparse-poll bench scenario (#275) and of the bench world both sparse
// scenarios share; journal-sparse-watch's are in test/bench-sparse-history-watch.test.ts
// (test/support/bench-sparse.ts says why). The journal smoke shard
// (test/bench-smoke-journal.test.ts) leaves the two scenarios to these files, which run them in the
// modes they exist to compare and assert what they measure: every write discovered with a latency,
// the owner's counters per tick, and the shadow's agreement counters, which must be able to move
// (an agent writing without a journal is counted unannounced) and must stay at zero when every
// writer announces. Also the parts of the bench world a wrong run would not show: the owner's
// counters exclude the writers' work (the meter itself, and a window in which the owner has nothing
// to write), a message is found only by its own marker, a state write is discovered once its usage
// or a higher one is shown, the count of undiscovered writes is live, latency stays within the poll
// schedule, and bad parameters are refused. The grid over tree sizes is
// scripts/bench/sparse-history-report.ts's job.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULTS as SETTINGS } from "../packages/pelegate/src/settings/schema.ts";
import type { Counters } from "../scripts/bench/counters.ts";
import {
  messageMarker,
  openSparseWorld,
  OwnerMeter,
  PARAMS_ENV,
  sparseParams,
  summarize,
  takeMentioned,
  takeShown,
  watchFollowUpMs,
} from "../scripts/bench/sparse-history-world.ts";
import { repo, runSparse, TOTAL_COUNTER } from "./support/bench-sparse.ts";

// A state-only workload: an owner message would be marked processed by the owner, whose own notice
// for that mailbox then matches the walk's change, so an unannounced writer could hide behind it.
const STATE_ONLY = { messageEveryMs: 1_000_000_000 };

test("journal-sparse-poll: every write discovered or missed, latency within the poll schedule, the owner's work alone", async () => {
  const [scan, shadow, silent] = await Promise.all([
    runSparse("journal-sparse-poll", { mode: "scan" }),
    runSparse("journal-sparse-poll", { mode: "shadow", active: 2, ...STATE_ONLY }),
    runSparse("journal-sparse-poll", { mode: "shadow", active: 2, unannounced: 1, ...STATE_ONLY }),
  ]);

  // Scan mode: both kinds of write made, every one found, with its latency; the walk's metadata
  // calls counted per tick; no shadow.
  assert.ok(scan.units > 0);
  const written = scan.info.written!;
  assert.ok(written.state > 0 && written.record > 0, JSON.stringify(written));
  assert.equal(scan.info.latencyMs.state.n, written.state);
  assert.equal(scan.info.latencyMs.record.n, written.record);
  assert.deepEqual(scan.info.missed, { state: 0, record: 0 });
  // Latency is the poll schedule in owner time: above 0, and at most a backed-off poll plus the
  // status reload's coalescing (a record is handed over before any coalescing).
  const bound = SETTINGS.mailbox.watchFallbackPollMaxMs + SETTINGS.ui.statusReloadCoalesceMs;
  for (const kind of ["state", "record"] as const) {
    const l = scan.info.latencyMs[kind];
    assert.ok((l.p50 ?? 0) > 0 && (l.max ?? Infinity) <= bound, `${kind}: ${JSON.stringify(l)}`);
  }
  // When the window closes, the writes of its last moments are not yet discovered: the count of
  // undiscovered writes is live, so the settle's zero above is a finding, not a constant.
  const backlog = scan.info.pendingAtWindowEnd!;
  assert.ok(backlog.state + backlog.record > 0, JSON.stringify(backlog));
  for (const name of ["metaOps", "readdirSync", "statSync"])
    assert.ok((scan.counters[name] ?? 0) > 0, `${name} counted`);
  assert.equal(scan.info.shadow, undefined, "scan mode builds no shadow");
  // Totals that are not work per tick stay out of the counters, which run.ts divides and judges.
  for (const r of [scan, shadow])
    for (const name of Object.keys(r.counters))
      assert.doesNotMatch(name, TOTAL_COUNTER, `${name} is a total, not work per unit`);

  // The writers' work is not the owner's: with state writes only, the owner writes nothing back
  // in the window (no message to mark processed; the shadow only reads the journal there, and
  // writes its stats at longer intervals and at close), so no write-side call may show, though
  // the active agents wrote state files and journal notices throughout the window.
  assert.ok(shadow.info.written!.state > 0 && shadow.info.written!.record === 0);
  for (const name of [
    "writeSync",
    "writeFileSync",
    "renameSync",
    "fsyncSync",
    "mkdirSync",
    "unlinkSync",
    "linkSync",
  ])
    assert.equal(shadow.counters[name], undefined, `the owner made ${name} calls`);

  // Shadow mode, every writer announcing: walk changes are matched and none is blamed.
  assert.ok((shadow.info.shadow?.matched ?? 0) > 0, JSON.stringify(shadow.info.shadow));
  assert.equal(shadow.info.shadow?.unannounced, 0, JSON.stringify(shadow.info.shadow));
  assert.equal(shadow.info.shadow?.pending, 0, "no shadow comparison is still pending at close");
  // Negative control: one agent writing without a journal (an older build) is counted.
  assert.ok((silent.info.shadow?.unannounced ?? 0) > 0, JSON.stringify(silent.info.shadow));
});

test("a mode this tree's journal.mode does not accept is skipped, never run as another mode", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-bench-sparse-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const counters = { add() {}, snapshot: () => ({}), reset() {}, wrapMethod: () => false };
  const world = await openSparseWorld(
    { tree: repo, counters, tmpDir: dir },
    { ...sparseParams(true), mode: "not-a-mode" },
    { fakeClock: true },
  );
  assert.ok("skipped" in world, "skipped");
  assert.match(world.skipped, /does not accept "not-a-mode"/);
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

test("watchFollowUpMs: covers the notice window and the status reload it arms, in sequence (#326)", () => {
  const { noticeCoalesceMs, statusReloadCoalesceMs } = {
    noticeCoalesceMs: SETTINGS.mailbox.noticeCoalesceMs,
    statusReloadCoalesceMs: SETTINGS.ui.statusReloadCoalesceMs,
  };
  const followUp = watchFollowUpMs(SETTINGS, 7);
  // The owner marks a missed record processed after the notice window, which arms a status
  // reload; a write made before that reload ran finds its timer armed and is shown early. With
  // the windows only maximised, the next write landed inside the reload window.
  assert.equal(followUp, noticeCoalesceMs + statusReloadCoalesceMs + 7);
  assert.ok(followUp > Math.max(noticeCoalesceMs, statusReloadCoalesceMs) + 7);
});
