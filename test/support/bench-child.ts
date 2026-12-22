// Runs one bench scenario at smoke size against this checkout, in its own bench child, as every
// bench smoke test does (bench-smoke.ts, bench-sparse.ts, bench-delivery.ts).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

export const repo = join(import.meta.dirname, "..", "..");

/** The scenario's result and the line it was printed on; fails the test when the scenario threw. */
export async function runBenchChild(
  scenario: string,
  env: Record<string, string> = {},
): Promise<{ result: any; line: string }> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [join(repo, "scripts/bench/child.ts"), "--scenario", scenario, "--tree", repo, "--smoke"],
    {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...env },
    },
  );
  const line = stdout.split("\n").find((l) => l.startsWith("BENCH_RESULT "));
  assert.ok(line, `${scenario}: no BENCH_RESULT line\n${stdout}`);
  const out = JSON.parse(line.slice("BENCH_RESULT ".length));
  assert.equal(out.ok, true, `${scenario} ${JSON.stringify(env)} failed:\n${out.error}`);
  return { result: out.result, line };
}
