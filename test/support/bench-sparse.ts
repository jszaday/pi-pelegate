// The bench child runner of the journal-sparse-* smoke tests (#275):
// test/bench-sparse-history.test.ts (the poll scenario and the bench world),
// test/bench-sparse-history-watch.test.ts (the watch scenario) and
// test/bench-sparse-history-journal.test.ts and test/bench-sparse-history-journal-watch.test.ts
// (the poll and the watch scenario in journal mode, #281). Several files,
// so each stays well inside the per-file timeout under a loaded suite: each child costs most of a
// second of CPU loading the production modules, and the watch children wait on real time.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { PARAMS_ENV } from "../../scripts/bench/sparse-history-world.ts";

export const repo = join(import.meta.dirname, "..", "..");
const childScript = join(repo, "scripts/bench/child.ts");

export interface SparseResult {
  units: number;
  counters: Record<string, number>;
  info: {
    written?: { state: number; record: number };
    missed: { state: number; record: number };
    pendingAtWindowEnd?: { state: number; record: number };
    shadow?: Record<string, number>;
    latencyMs: Record<"state" | "record", { n: number; p50?: number; max?: number }>;
  };
}

/** Runs one journal-sparse-* scenario at smoke size in a bench child, with `params` over its defaults. */
export async function runSparse(
  scenario: string,
  params: Record<string, unknown>,
): Promise<SparseResult> {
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
  return out.result as SparseResult;
}

/** Counter names that are totals, not work per unit; run.ts would divide and judge them. */
export const TOTAL_COUNTER = /^(missed|shadow)\./;
