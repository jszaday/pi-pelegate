// The bench child runner of the journal-sparse-* smoke tests (#275):
// test/bench-sparse-history.test.ts (the poll scenario and the bench world),
// test/bench-sparse-history-watch.test.ts (the watch scenario) and
// test/bench-sparse-history-journal.test.ts (the poll scenario's journal checks, #281). Several files,
// so each stays well inside the per-file timeout under a loaded suite: each child costs about 2 s of
// CPU (loading the production modules and running the scenario), so a test runs one child at a
// time, and the watch children wait on real time.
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
