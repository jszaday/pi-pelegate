// The journal write-path scenarios (#254) are the gate of design 12.6: `shadow` may be the default
// only if the notice costs no more than the larger of 5 percent and twice the run-to-run spread. A
// gate that cannot trip proves nothing, so this drives the scenarios in the three modes and checks
// that the counters tell them apart: the real notifier adds one write per write and no fsync, and the
// negative control (an fsync per notice) adds one fsync per write, which the verdict flags.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { compare, perUnit, type ScenarioRun } from "../scripts/bench/verdict.ts";

const repo = join(import.meta.dirname, "..");
const childScript = join(repo, "scripts/bench/child.ts");

async function run(scenario: string, mode: string): Promise<ScenarioRun> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [childScript, "--scenario", scenario, "--tree", repo, "--smoke"],
    {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PELEGATE_BENCH_JOURNAL: mode },
    },
  );
  const line = stdout.split("\n").find((l) => l.startsWith("BENCH_RESULT "));
  assert.ok(line, `${scenario}/${mode}: no BENCH_RESULT line\n${stdout}`);
  const out = JSON.parse(line.slice("BENCH_RESULT ".length));
  assert.equal(out.ok, true, `${scenario}/${mode} failed:\n${out.error}`);
  assert.equal(out.result.skipped, undefined, `${scenario}/${mode} skipped: ${out.result.skipped}`);
  return out.result as ScenarioRun;
}

for (const scenario of ["journal-write-append", "journal-write-state"]) {
  test(`${scenario}: the notice is one write and no fsync, and an fsync per notice is flagged`, async () => {
    const [none, real, fsync] = await Promise.all([
      run(scenario, "none"),
      run(scenario, "real"),
      run(scenario, "fsync"),
    ]);
    const n = perUnit(none);
    const r = perUnit(real);
    const f = perUnit(fsync);
    assert.equal(
      (r.writeSync ?? 0) - (n.writeSync ?? 0),
      1,
      "the real notifier adds exactly one write per write",
    );
    assert.equal(r.fsyncSync ?? 0, n.fsyncSync ?? 0, "and no fsync: the journal is advisory");
    assert.equal(
      (f.fsyncSync ?? 0) - (n.fsyncSync ?? 0),
      1,
      "the control adds exactly one fsync per write",
    );
    const verdict = (a: ScenarioRun, b: ScenarioRun) =>
      compare(a, b).find((row) => row.counter === "fsyncSync")!.verdict;
    assert.equal(verdict(none, real), "ok", "the real notifier passes the fsync check");
    assert.equal(verdict(none, fsync), "REGRESSION", "the negative control trips it");
  });
}

test("journal-first-write opens the series: its migration, lock and header are counted, and the baseline has none of them", async () => {
  const [none, real] = await Promise.all([
    run("journal-first-write", "none"),
    run("journal-first-write", "real"),
  ]);
  assert.ok((perUnit(real).linkSync ?? 0) >= 1, "the header segment is linked into place");
  assert.equal(perUnit(none).linkSync ?? 0, 0);
  assert.ok(
    perUnit(real).fsyncSync! > perUnit(none).fsyncSync!,
    "the open fsyncs its marker and header",
  );
});
