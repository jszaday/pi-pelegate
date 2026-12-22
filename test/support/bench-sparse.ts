// The bench child runner of the journal-sparse-* smoke tests (#275), in five files:
// - the poll scenario: test/bench-sparse-history.test.ts (with the bench world) and
//   test/bench-sparse-history-journal.test.ts (its journal checks, #281);
// - the watch scenario: test/bench-sparse-history-watch.test.ts (discovery),
//   test/bench-sparse-history-missed.test.ts and test/bench-sparse-history-stall.test.ts (misses).
//
// The runner's 10 s limit holds for each test, and on Node 22.19 for the whole file too. A child costs
// about 1 s of CPU, most of it loading the production modules, and takes several times that when busy
// processes share the cores. So a test runs one child at a time, and the watch checks, whose children
// also wait on real time, have one child per file (#399).
import assert from "node:assert/strict";
import { PARAMS_ENV } from "../../scripts/bench/sparse-history-world.ts";
import { runBenchChild } from "./bench-child.ts";

export { repo } from "./bench-child.ts";

export interface SparseResult {
  units: number;
  counters: Record<string, number>;
  info: {
    written?: { state: number; record: number };
    missed: { state: number; record: number };
    pendingAtWindowEnd?: { state: number; record: number };
    alerts?: Record<string, number>;
    latencyMs: Record<"state" | "record", { n: number; p50?: number; max?: number }>;
  };
}

/** Runs one journal-sparse-* scenario at smoke size in a bench child, with `params` over its defaults. */
export async function runSparse(
  scenario: string,
  params: Record<string, unknown>,
): Promise<SparseResult> {
  const { result } = await runBenchChild(scenario, { [PARAMS_ENV]: JSON.stringify(params) });
  assert.equal(result.skipped, undefined, `${scenario} skipped: ${result.skipped}`);
  return result as SparseResult;
}

/** Counter names that are totals, not work per unit; run.ts would divide and judge them. */
export const TOTAL_COUNTER = /^(missed|alerts)\./;
