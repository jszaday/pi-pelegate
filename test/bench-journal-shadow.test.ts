// Smoke checks of the journal shadow tick scenarios (#276), one bench child per scenario at the
// smallest workload (--smoke). The parent-against-head timing is the bench's job (`npm run bench`);
// here the scenarios must run and their per-tick work must be the shadow's documented cost.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { perUnit, type ScenarioRun } from "../scripts/bench/verdict.ts";

const repo = join(import.meta.dirname, "..");
const childScript = join(repo, "scripts/bench/child.ts");

async function run(scenario: string): Promise<ScenarioRun> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [childScript, "--scenario", scenario, "--tree", repo, "--smoke"],
    { encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const line = stdout.split("\n").find((l) => l.startsWith("BENCH_RESULT "));
  assert.ok(line, `${scenario}: no BENCH_RESULT line\n${stdout}`);
  const out = JSON.parse(line.slice("BENCH_RESULT ".length));
  assert.equal(out.ok, true, `${scenario} failed:\n${out.error}`);
  assert.equal(out.result.skipped, undefined, `${scenario} skipped: ${out.result.skipped}`);
  return out.result as ScenarioRun;
}

test("journal-shadow-tick-idle: a tick reads the marker, lists twice and stats each of 32 series twice", async () => {
  const unit = perUnit(await run("journal-shadow-tick-idle"));
  assert.equal(unit.readFileSync, 1);
  assert.equal(unit.readdirSync, 2);
  assert.equal(unit.statSync, 64);
});

test("journal-shadow-tick-busy: a tick opens only the series with news", async () => {
  const unit = perUnit(await run("journal-shadow-tick-busy"));
  assert.equal(unit.readdirSync, 2);
  assert.ok((unit.openSync ?? 0) >= 8, `opens per tick: ${unit.openSync}`);
});
