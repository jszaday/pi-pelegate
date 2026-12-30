import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";

const RUN_TS = join(import.meta.dirname, "..", "scripts", "bench", "run.ts");
// Every case names only trees that do not exist, so a parser regression cannot start a benchmark.
const TREE = "/nonexistent-pelegate-tree";
const BASE = "/nonexistent-pelegate-base";
const HEAD = "/nonexistent-pelegate-head";
const runBench = (args: string[]) =>
  spawnSync(process.execPath, [RUN_TS, ...args], { encoding: "utf8", timeout: 30_000 });

describe("scripts/bench/run.ts argument validation (#305)", () => {
  it("rejects --discovery with pointers to discovery-grid.ts and child.ts", () => {
    for (const args of [
      ["--tree", TREE, "--scenario", "discovery-scoped-scan", "--discovery", '{"mailboxes":1024}'],
      ["--tree", TREE, "--discovery={}"],
    ]) {
      const out = runBench(args);
      assert.equal(out.status, 2);
      assert.match(out.stderr, /--discovery/);
      assert.match(out.stderr, /discovery-grid\.ts/);
      assert.match(out.stderr, /child\.ts/);
      assert.match(out.stderr, /usage:/);
    }
  });

  it("rejects unknown, misspelled, positional, repeated, and malformed flags with exit 2", () => {
    const cases: Array<[string[], RegExp]> = [
      [["--tree", TREE, "--senario", "foo"], /unknown option --senario/],
      [["--tree", TREE, "--no-timings"], /unknown option --no-timings/],
      [["--tree", TREE, "extra"], /unexpected argument extra/],
      [["--tree", TREE, "--scenario"], /option --scenario requires a value/],
      [["--tree", TREE, "--scenario", "--no-timing"], /option --scenario requires a value/],
      [["--tree", TREE, "--scenario="], /option --scenario requires a value/],
      [["--tree", TREE, "--no-timing=1"], /option --no-timing does not take a value/],
      [["--tree", TREE, "--scenario", ""], /option --scenario requires a value/],
      [["--tree", TREE, "--tree", TREE], /option --tree was given twice/],
      [["--tree", TREE, `--tree=${TREE}`], /option --tree was given twice/],
      [["--tree", TREE, "--no-timing", "--no-timing"], /option --no-timing was given twice/],
    ];
    for (const [args, pattern] of cases) {
      const out = runBench(args);
      assert.equal(out.status, 2, `expected exit 2 for ${args.join(" ")}`);
      assert.match(out.stderr, pattern);
      assert.match(out.stderr, /usage:/);
    }
  });

  it("accepts every documented flag in space and equals form, up to the checkout check", () => {
    const cases: Array<[string[], string]> = [
      [["--tree", TREE, "--scenario", "s", "--scenarios", "d", "--out", "o", "--no-timing"], TREE],
      [[`--tree=${TREE}`, "--scenario=s", "--scenarios=d", "--out=o", "--no-timing"], TREE],
      [["--base", BASE, "--head", HEAD], BASE],
      [[`--base=${BASE}`, `--head=${HEAD}`], BASE],
    ];
    for (const [args, tree] of cases) {
      const out = runBench(args);
      assert.equal(out.status, 2, `expected exit 2 for ${args.join(" ")}`);
      assert.ok(out.stderr.includes(`${tree} is not a pelegate checkout`), out.stderr);
    }
  });
});
