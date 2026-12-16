// CPU time of the peer-burst delivery step, base against head, as a backstop to the counters: it
// notices cost the counters do not count (parsing, allocation). Each run is a fresh child process of
// this one, so base and head share the cores the caller pinned, and the runs alternate (base, head,
// base, head, ...) so a drifting machine moves both sides together.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { type PreparedBurst, prepareBurst } from "./scenarios/peer-burst.ts";

export interface TimingResult {
  name: string;
  baseMs: number;
  headMs: number;
  ratio: number;
  flagged: boolean;
  reps: number;
}

/** Tunables of the comparison. The ratio threshold and the reps are the ones to revisit with measured spread. */
export const TIMING = {
  /** Head over base CPU ratio above which a change is flagged (when the ranges also separate). */
  flagRatio: 1.1,
  /** Pairs measured before the comparison may stop. */
  minReps: 5,
  /** Hard cap on pairs. */
  maxReps: 40,
  /** Wall-clock budget for the whole comparison; no new pair starts after it. */
  budgetMs: 60_000,
  /** A timing child that runs longer than this is killed and the run ends with exit 2. */
  childTimeoutMs: 120_000,
  /** Lower and upper quantile of the paired ratios that decide whether the answer is settled. */
  lowQuantile: 0.25,
  highQuantile: 0.75,
};

const CHILD_FLAG = "--timing-child";

function quantile(sorted: number[], q: number): number {
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

const sortedCopy = (values: number[]): number[] => [...values].sort((a, b) => a - b);
const median = (values: number[]): number => quantile(sortedCopy(values), 0.5);

/** One fresh process: seed the burst, bracket the delivery step with process.cpuUsage, print the ms. */
function measureOnce(tree: string): number {
  const run = spawnSync(
    process.execPath,
    [...process.execArgv, fileURLToPath(import.meta.url), CHILD_FLAG, tree],
    { encoding: "utf8", env: process.env, timeout: TIMING.childTimeoutMs },
  );
  if (run.error !== undefined) {
    throw new Error(
      `timing child for ${tree} did not finish within ${TIMING.childTimeoutMs} ms (${run.error.message}). It hung or was killed; run it alone to find the cause.`,
    );
  }
  const line = run.stdout.split("\n").find((l) => l.startsWith("CPU_MS "));
  if (run.status !== 0 || line === undefined) {
    throw new Error(
      `timing child for ${tree} failed (exit ${run.status}): ${(run.stderr || run.stdout).slice(0, 500)}. Run the scenario alone with scripts/bench/child.ts to see the cause.`,
    );
  }
  return Number(line.slice("CPU_MS ".length));
}

export default async function timing(ctx: {
  baseTree: string;
  headTree: string;
}): Promise<TimingResult[]> {
  const base: number[] = [];
  const head: number[] = [];
  const pairRatios: number[] = [];
  const started = Date.now();
  while (base.length < TIMING.maxReps) {
    base.push(measureOnce(ctx.baseTree));
    head.push(measureOnce(ctx.headTree));
    pairRatios.push(head.at(-1)! / base.at(-1)!);
    if (base.length < TIMING.minReps) continue;
    const sorted = sortedCopy(pairRatios);
    const lo = quantile(sorted, TIMING.lowQuantile);
    const hi = quantile(sorted, TIMING.highQuantile);
    // Settled: the middle half of the paired ratios sits wholly on one side of the threshold.
    if (lo > TIMING.flagRatio || hi < TIMING.flagRatio) break;
    if (Date.now() - started > TIMING.budgetMs) break;
  }
  const baseMs = median(base);
  const headMs = median(head);
  const ratio = headMs / baseMs;
  // The ranges separate when the head's lower quartile clears the base's upper quartile.
  const separated =
    quantile(sortedCopy(head), TIMING.lowQuantile) >
    quantile(sortedCopy(base), TIMING.highQuantile);
  return [
    {
      name: "peer-burst delivery CPU",
      baseMs,
      headMs,
      ratio,
      flagged: ratio > TIMING.flagRatio && separated,
      reps: base.length,
    },
  ];
}

if (process.argv[2] === CHILD_FLAG) {
  const tree = process.argv[3]!;
  // Isolate from any live hc, as the test environment does.
  for (const key of [
    "HC_SOCKET",
    "HC_TERMINAL_SOCKET",
    "HC_TERMINAL_ID",
    "HC_SCOPE",
    "HC_SESSION",
  ]) {
    delete process.env[key];
  }
  const prepared: PreparedBurst | { skipped: string } = await prepareBurst(tree);
  if ("skipped" in prepared) {
    console.error(prepared.skipped);
    process.exit(2);
  }
  const before = process.cpuUsage();
  prepared.step();
  const used = process.cpuUsage(before);
  const delivered = prepared.delivered();
  await prepared.cleanup();
  if (delivered === 0)
    throw new Error("timing child: the burst delivered nothing; the step measured no work");
  console.log(`CPU_MS ${(used.user + used.system) / 1000}`);
}
