// Smoke checks of the journal-sparse-* bench scenarios (#275), each a bench child at the smoke size
// (--smoke), run concurrently so the file stays well inside the suite's per-file timeout. The journal
// smoke shard (test/bench-smoke-journal.test.ts) leaves these two scenarios to this file, which runs
// them in the modes they exist to compare and asserts what they measure: every write discovered with
// a latency, the owner's counters per tick, and the shadow's agreement counters, which must be able
// to move (an agent writing without a journal is counted unannounced) and must stay at zero when
// every writer announces. Also the parts of the bench world a wrong run would not show: the owner's
// counters exclude the writers' work, and bad parameters are refused. The grid over tree sizes is
// scripts/bench/sparse-history-report.ts's job.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { Counters } from "../scripts/bench/counters.ts";
import {
  openSparseWorld,
  OwnerMeter,
  PARAMS_ENV,
  sparseParams,
  summarize,
} from "../scripts/bench/sparse-history-world.ts";

const repo = join(import.meta.dirname, "..");
const childScript = join(repo, "scripts/bench/child.ts");

interface Result {
  units: number;
  counters: Record<string, number>;
  info: {
    written?: { state: number; record: number };
    latencyMs: Record<"state" | "record", { n: number; p50?: number }>;
  };
}

async function run(scenario: string, params: Record<string, unknown>): Promise<Result> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [childScript, "--scenario", scenario, "--tree", repo, "--smoke"],
    {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, [PARAMS_ENV]: JSON.stringify(params) },
    },
  );
  const line = stdout.split("\n").find((l) => l.startsWith("BENCH_RESULT "));
  assert.ok(line, `${scenario}: no BENCH_RESULT line\n${stdout}`);
  const out = JSON.parse(line.slice("BENCH_RESULT ".length));
  assert.equal(out.ok, true, `${scenario} ${JSON.stringify(params)} failed:\n${out.error}`);
  assert.equal(out.result.skipped, undefined, `${scenario} skipped: ${out.result.skipped}`);
  return out.result as Result;
}

// A state-only workload: an owner message would be marked processed by the owner, whose own notice
// for that mailbox then matches the walk's change, so an unannounced writer could hide behind it.
const STATE_ONLY = { messageEveryMs: 1_000_000_000 };

test("journal-sparse-*: the scenarios discover every write and count what they exist to compare", async () => {
  const [scan, shadow, silent, watch] = await Promise.all([
    run("journal-sparse-poll", { mode: "scan" }),
    run("journal-sparse-poll", { mode: "shadow", active: 2, ...STATE_ONLY }),
    run("journal-sparse-poll", { mode: "shadow", active: 2, unannounced: 1, ...STATE_ONLY }),
    run("journal-sparse-watch", { mode: "shadow" }),
  ]);

  // Poll, scan mode: both kinds of write made, every one found, with its latency; the walk's
  // metadata calls counted per tick; no shadow.
  assert.ok(scan.units > 0);
  const written = scan.info.written!;
  assert.ok(written.state > 0 && written.record > 0, JSON.stringify(written));
  assert.equal(scan.info.latencyMs.state.n, written.state);
  assert.equal(scan.info.latencyMs.record.n, written.record);
  assert.equal(scan.counters["missed.state"], 0);
  assert.equal(scan.counters["missed.record"], 0);
  for (const name of ["metaOps", "readdirSync", "statSync"])
    assert.ok((scan.counters[name] ?? 0) > 0, `${name} counted`);
  assert.equal(scan.counters["shadow.matched"], undefined, "scan mode builds no shadow");

  // Shadow mode, every writer announcing: walk changes are matched and none is blamed.
  assert.ok((shadow.counters["shadow.matched"] ?? 0) > 0, JSON.stringify(shadow.counters));
  assert.equal(shadow.counters["shadow.unannounced"], 0, JSON.stringify(shadow.counters));
  assert.equal(shadow.counters["shadow.pending"], 0, "the settle period ends every grace window");
  // Negative control: one agent writing without a journal (an older build) is counted.
  assert.ok((silent.counters["shadow.unannounced"] ?? 0) > 0, JSON.stringify(silent.counters));

  // Watch: one discovery per write, none missed, owner work per write counted.
  assert.equal(watch.units, watch.info.latencyMs.state.n + watch.info.latencyMs.record.n);
  assert.equal(watch.counters["missed.state"] + watch.counters["missed.record"], 0);
  assert.ok((watch.counters.metaOps ?? 0) > 0);
  assert.ok(watch.counters["shadow.matched"] !== undefined, "shadow mode builds a shadow");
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
  process.env[PARAMS_ENV] = JSON.stringify({ messageEveryMs: 1000, tickMs: 250 });
  assert.equal(sparseParams(true).tickMs, 250);
});
