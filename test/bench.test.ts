import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readKind } from "../scripts/bench/read-kinds.ts";
import { compare, compareLatency, LATENCY_FLOOR_MS } from "../scripts/bench/verdict.ts";
import { SMOKE_SHARDS, type Shard, shardScenarios } from "./support/bench-smoke.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const runScript = join(repo, "scripts/bench/run.ts");
const realScenarios = join(repo, "scripts/bench/scenarios");

// A scenario that does the same logical read in the way its tree's mode.txt names.
const READS = `
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
const N = 30;
export default {
  name: "reads",
  unit: "read",
  async run(ctx) {
    const mode = fs.readFileSync(join(ctx.tree, "mode.txt"), "utf8").trim();
    const file = join(ctx.tree, "data.txt");
    ctx.counters.reset();
    if (mode === "one") fs.readFileSync(file);
    else if (mode === "open") {
      for (let i = 0; i < N; i++) {
        const fd = fs.openSync(file, "r");
        fs.readSync(fd, Buffer.alloc(8), 0, 8, 0);
        fs.closeSync(fd);
      }
    } else if (mode === "callback") {
      for (let i = 0; i < N; i++) await new Promise((r) => fs.readFile(file, () => r()));
    } else if (mode === "stream") {
      for (let i = 0; i < N; i++) await new Promise((r) => fs.createReadStream(file).on("data", () => {}).on("close", r));
    } else if (mode === "promises") {
      for (let i = 0; i < N; i++) await fs.promises.readFile(file);
    } else if (mode === "promises-named") {
      for (let i = 0; i < N; i++) await readFile(file);
    } else throw new Error("unknown mode " + mode);
    return { units: 1, counters: ctx.counters.snapshot() };
  },
};
`;

interface Fixture {
  root: string;
  scenarios: string;
  tree(mode: string): string;
  done(): void;
}

function fixture(files: Record<string, string> = { "reads.ts": READS }): Fixture {
  const root = mkdtempSync(join(tmpdir(), "pelegate-benchtest-"));
  const scenarios = join(root, "scenarios");
  mkdirSync(scenarios);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(scenarios, name), text);
  let n = 0;
  return {
    root,
    scenarios,
    tree(mode) {
      const dir = join(root, `tree-${n++}`);
      mkdirSync(join(dir, "packages/pelegate/src"), { recursive: true });
      writeFileSync(join(dir, "mode.txt"), mode);
      writeFileSync(join(dir, "data.txt"), "payload");
      return dir;
    },
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

function bench(f: Fixture, base: string, head: string, extra: string[] = [], env = {}) {
  return spawnSync(
    process.execPath,
    [
      runScript,
      "--base",
      base,
      "--head",
      head,
      "--scenarios",
      f.scenarios,
      "--no-timing",
      ...extra,
    ],
    { encoding: "utf8", env: { ...process.env, ...env }, timeout: 60_000 },
  );
}

test("compare flags a counter that rises past the margin and not one within it", () => {
  const rows = compare(
    { units: 1, counters: { a: 10, b: 10 } },
    { units: 1, counters: { a: 12, b: 10.5 } },
  );
  assert.equal(rows.find((r) => r.counter === "a")?.verdict, "REGRESSION");
  assert.equal(rows.find((r) => r.counter === "b")?.verdict, "ok");
});

test("compareLatency flags a wait most samples pay, whatever one stray sample on either side does", () => {
  const verdict = (base: number[], head: number[]) =>
    compareLatency(
      { units: 1, counters: {}, latencyMs: { lone: base } },
      { units: 1, counters: {}, latencyMs: { lone: head } },
    )[0]?.verdict;
  const fast = [7, 8, 8, 9, 10];
  const slow = [506, 507, 508, 509, 510];
  assert.equal(verdict(fast, slow), "REGRESSION");
  assert.equal(verdict(slow, fast), "better");
  assert.equal(verdict([7, 8, 8, 9, 480], slow), "REGRESSION", "one slow base sample");
  assert.equal(verdict(fast, [8, 507, 508, 509, 510]), "REGRESSION", "one fast head sample");
  assert.equal(verdict([7, 8, 8, 9, 480], [8, 507, 508, 509, 510]), "REGRESSION", "both");
  const delegate = [86, 88, 90, 92, 131];
  assert.equal(
    verdict(
      delegate,
      delegate.map((ms) => ms + 75),
    ),
    "REGRESSION",
    "one more status poll, past an outlier",
  );
  assert.equal(verdict(fast, [7, 8, 9, 10, 900]), "ok", "one slow head sample");
  const past = 9 + LATENCY_FLOOR_MS;
  assert.equal(verdict(fast, [past, past, past, past, past]), "ok", "at the floor");
  assert.equal(verdict([1000], [1090]), "ok", "within 10% of base");
});

test("compareLatency reports a step only one side sampled", () => {
  const [row, ...rest] = compareLatency(
    { units: 1, counters: {}, latencyMs: { lone: [5], gone: [] } },
    { units: 1, counters: {} },
  );
  assert.deepEqual(rest, []);
  assert.deepEqual(
    [row?.step, row?.base?.median, row?.head, row?.verdict],
    ["lone", 5, undefined, "one side only"],
  );
});

test("a scenario's latencies are printed with the quartiles the verdict compares and a wide gap exits 1", () => {
  const f = fixture({
    "waits.ts": `
import fs from "node:fs";
import { join } from "node:path";
export default {
  name: "waits",
  unit: "round",
  async run(ctx) {
    const ms = Number(fs.readFileSync(join(ctx.tree, "mode.txt"), "utf8"));
    return { units: 1, counters: {}, latencyMs: { lone: [ms, ms + 2, ms + 10] } };
  },
};
`,
  });
  try {
    const fast = f.tree("5");
    const slow = bench(f, fast, f.tree("505"));
    assert.equal(slow.status, 1, slow.stdout + slow.stderr);
    assert.match(
      slow.stdout,
      /lone\s+7 \[6-11\] n=3\s+507 \[506-511\] n=3\s+REGRESSION/,
      slow.stdout,
    );
    const same = bench(f, fast, f.tree("9"));
    assert.equal(same.status, 0, same.stdout + same.stderr);
  } finally {
    f.done();
  }
});

test("one read swapped for 30 of any other fs API is flagged (every fs function is counted)", () => {
  const f = fixture();
  try {
    const base = f.tree("one");
    for (const mode of ["open", "callback", "stream", "promises", "promises-named"]) {
      const r = bench(f, base, f.tree(mode));
      assert.equal(r.status, 1, `${mode}: expected a flagged regression\n${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /REGRESSION/);
    }
  } finally {
    f.done();
  }
});

test("negative control: the same reads on both sides flag nothing", () => {
  const f = fixture();
  try {
    const r = bench(f, f.tree("one"), f.tree("one"));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /no regression flagged/);
  } finally {
    f.done();
  }
});

test("a scenario that cannot be loaded exits 2, not 1 (a crash is not a regression)", () => {
  const f = fixture({ "broken.ts": 'throw new Error("boom at import");' });
  try {
    const r = bench(f, f.tree("one"), f.tree("one"));
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /boom at import/);
    assert.match(r.stderr, /not a regression/);
  } finally {
    f.done();
  }
});

test("a scenario that throws while running exits 2 and leaves no temp directory", () => {
  const f = fixture({
    "throws.ts":
      'export default { name: "throws", unit: "x", async run() { throw new Error("boom in run"); } };',
  });
  const tmp = mkdtempSync(join(tmpdir(), "pelegate-benchtmp-"));
  try {
    const r = bench(f, f.tree("one"), f.tree("one"), [], { TMPDIR: tmp });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /boom in run/);
    assert.deepEqual(readdirSync(tmp), []);
  } finally {
    f.done();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a failing timing child exits 2, not 1", () => {
  const f = fixture();
  try {
    // The fake trees hold no pelegate modules, so the timing child cannot prepare its burst.
    const r = spawnSync(
      process.execPath,
      [runScript, "--base", f.tree("one"), "--head", f.tree("one"), "--scenarios", f.scenarios],
      { encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /timing child/);
  } finally {
    f.done();
  }
});
// The smoke pass over the shipped scenarios lives in test/bench-smoke-*.test.ts, one file per family
// (test/support/bench-smoke.ts); every scenario must be run by exactly one of them, and every shard
// needs its file.
test("every bench scenario belongs to exactly one smoke shard", () => {
  const all = readdirSync(realScenarios)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => f.slice(0, -3))
    .sort();
  const shards = (Object.keys(SMOKE_SHARDS) as Shard[]).flatMap(shardScenarios);
  assert.equal(new Set(shards).size, shards.length, `a scenario is in two shards: ${shards}`);
  assert.deepEqual([...shards].sort(), all);
  for (const shard of Object.keys(SMOKE_SHARDS) as Shard[]) {
    assert.ok(shardScenarios(shard).length > 0, `the ${shard} shard runs nothing`);
    const file = `bench-smoke-${shard}.test.ts`;
    assert.match(
      readFileSync(join(repo, "test", file), "utf8"),
      new RegExp(`smokeShard\\("${shard}"`),
      `${file} must run the ${shard} shard`,
    );
  }
});

test("readKind sorts mailbox files by what the store reads them as", () => {
  const box = "/data/mailboxes/scope/agent";
  assert.equal(readKind(`${box}/state.json`), "state");
  assert.equal(readKind(`${box}/processed-owner.json`), "processed");
  assert.equal(readKind(`${box}/bootstrap.json`), "other");
  assert.equal(readKind(`${box}/steer/0001-abc.json`), "record");
  assert.equal(readKind("/proc/sys/kernel/random/boot_id"), "other");
  assert.equal(readKind(`${box}/steer/0001-abc.tmp`), "other");
});
