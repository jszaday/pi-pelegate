import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";

const RUN_TS = join(import.meta.dirname, "..", "scripts", "bench", "run.ts");
const runBench = (args: string[]) =>
  spawnSync(process.execPath, [RUN_TS, ...args], { encoding: "utf8" });

describe("scripts/bench/run.ts argument validation (#305)", () => {
  it("rejects --discovery with pointers to discovery-grid.ts and child.ts", () => {
    for (const args of [
      ["--tree", ".", "--scenario", "discovery-scoped-scan", "--discovery", '{"mailboxes":1024}'],
      ["--tree", ".", "--discovery={}"],
    ]) {
      const out = runBench(args);
      assert.equal(out.status, 2);
      assert.match(out.stderr, /--discovery/);
      assert.match(out.stderr, /discovery-grid\.ts/);
      assert.match(out.stderr, /child\.ts/);
      assert.match(out.stderr, /usage:/);
    }
  });

  it("rejects unknown, misspelled, positional, and malformed flags with exit 2", () => {
    const cases: Array<[string[], RegExp]> = [
      [["--tree", ".", "--senario", "foo"], /unknown option --senario/],
      [["--tree", ".", "--no-timings"], /unknown option --no-timings/],
      [["--tree", ".", "extra"], /unexpected argument extra/],
      [["--tree", ".", "--scenario"], /option --scenario requires a value/],
      [["--tree", ".", "--scenario", "--no-timing"], /option --scenario requires a value/],
      [["--tree", ".", "--scenario="], /option --scenario requires a value/],
      [["--tree", ".", "--no-timing=1"], /option --no-timing does not take a value/],
    ];
    for (const [args, pattern] of cases) {
      const out = runBench(args);
      assert.equal(out.status, 2, `expected exit 2 for ${args.join(" ")}`);
      assert.match(out.stderr, pattern);
      assert.match(out.stderr, /usage:/);
    }
  });

  it("accepts all documented flags in both space and equals forms", () => {
    const out = runBench([
      "--tree",
      "/nonexistent-pelegate-tree",
      "--scenario=discovery-scoped-scan",
      "--no-timing",
    ]);
    assert.equal(out.status, 2);
    assert.match(out.stderr, /is not a pelegate checkout/);
  });
});
