// The smoke pass over the shipped bench scenarios (#272): every scenario, at its smoke size, against this
// checkout, each in its own bench child. A scenario must finish and pass its own sanity checks (a scenario
// that throws, or one whose setup no longer builds what it measures, fails here instead of only when
// someone runs npm run bench), and skipping is a failure too: this tree has every module the scenarios
// import.
//
// Each child costs about half a second of CPU even at smoke size, almost all of it loading the production
// modules (a second run of a scenario in a warm process takes a tenth of that), and the children cannot
// share a process: the discovery scenarios replace node:fs functions, fs.watch and JSON.parse for the life
// of their process. So the pass is split into shards by scenario family, one test file each, which the
// test runner schedules like any other file: a new scenario adds to its own family's file, and no file
// holds the whole pass under the suite's per-file timeout. Inside a file, at most one child per available
// core runs at a time.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const repo = join(import.meta.dirname, "..", "..");
const childScript = join(repo, "scripts/bench/child.ts");
const scenarioDir = join(repo, "scripts/bench/scenarios");

/**
 * Scenario families with a smoke file of their own (test/bench-smoke-<family>.test.ts), by name prefix.
 * `other` takes every scenario that no prefix claims, so a scenario is never left out of the pass.
 */
export const SMOKE_SHARDS = {
  discovery: "discovery-",
  journal: "journal-",
  scoped: "scoped-",
  status: "status-",
  other: undefined,
} as const;

export type Shard = keyof typeof SMOKE_SHARDS;

/** The scenario names that `shard` runs, sorted. */
export function shardScenarios(shard: Shard): string[] {
  const prefixes = Object.values(SMOKE_SHARDS).filter((p) => p !== undefined);
  const own = SMOKE_SHARDS[shard];
  return readdirSync(scenarioDir)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => f.slice(0, -3))
    .filter((name) =>
      own === undefined ? !prefixes.some((p) => name.startsWith(p)) : name.startsWith(own),
    )
    .sort();
}

export interface SmokeResult {
  units: number;
  wallMs: number;
  counters: Record<string, number>;
  skipped?: string;
}

export interface ShardOptions {
  /** Assertions on a scenario's result, after the common ones. */
  check?: (name: string, result: SmokeResult, line: string) => void;
  /** Variables added to the children's environment. */
  env?: Record<string, string>;
  /**
   * Scenarios of the shard that another test file already runs at smoke size, with checks of its
   * own, so the pass does not run them twice. Each must be a scenario of the shard.
   */
  coveredElsewhere?: readonly string[];
  /**
   * Scenarios of the shard that this tree has nothing to measure for, each with the reason its run
   * must report as skipped: the scenario stays for comparisons of older trees, and a run here that
   * measured anything, or skipped for another reason, fails.
   */
  skippedHere?: Readonly<Record<string, RegExp>>;
}

/** Defines one test per scenario of `shard`, run at most one per available core at a time. */
export function smokeShard(
  shard: Shard,
  { check, env, coveredElsewhere = [], skippedHere = {} }: ShardOptions = {},
): void {
  const all = shardScenarios(shard);
  for (const [list, names] of [
    ["coveredElsewhere", coveredElsewhere],
    ["skippedHere", Object.keys(skippedHere)],
  ] as const)
    for (const name of names)
      if (!all.includes(name))
        throw new Error(
          `bench smoke shard ${shard}: ${name} is listed in ${list} but is not one of its scenarios; remove it from ${list}`,
        );
  const names = all.filter((name) => !coveredElsewhere.includes(name));
  test(
    `every ${shard} bench scenario runs to completion on this tree (smoke sizes)`,
    { concurrency: availableParallelism() },
    async (t) => {
      assert.ok(names.length > 0, `no ${shard} scenarios found in ${scenarioDir}`);
      await Promise.all(
        names.map((name) =>
          t.test(name, async () => {
            const { stdout } = await promisify(execFile)(
              process.execPath,
              [childScript, "--scenario", name, "--tree", repo, "--smoke"],
              {
                encoding: "utf8",
                timeout: 60_000,
                maxBuffer: 16 * 1024 * 1024,
                env: { ...process.env, ...env },
              },
            );
            const line = stdout.split("\n").find((l) => l.startsWith("BENCH_RESULT "));
            assert.ok(line, `${name}: no BENCH_RESULT line\n${stdout}`);
            const out = JSON.parse(line.slice("BENCH_RESULT ".length));
            assert.equal(out.ok, true, `${name} failed:\n${out.error}`);
            const result = out.result as SmokeResult;
            const skips = skippedHere[name];
            if (skips !== undefined) {
              assert.match(result.skipped ?? "", skips, `${name} ran or skipped otherwise`);
              return;
            }
            assert.equal(result.skipped, undefined, `${name} skipped: ${result.skipped}`);
            assert.ok(result.units > 0, `${name} measured no units`);
            check?.(name, result, line);
          }),
        ),
      );
    },
  );
}
