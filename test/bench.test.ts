import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readKind } from "../scripts/bench/read-kinds.ts";
import { compare } from "../scripts/bench/verdict.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const runScript = join(repo, "scripts/bench/run.ts");
const childScript = join(repo, "scripts/bench/child.ts");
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

// Runs fn over items with at most `limit` in flight; results keep the order of items, and the first
// rejection is thrown once the workers already started have settled.
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = Array.from({ length: items.length }) as R[];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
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
// Every shipped scenario, at its smoke size, against this checkout: each must finish and pass its own
// sanity checks (a scenario that throws, or one whose setup no longer builds what it measures, fails
// here instead of only when someone runs npm run bench). Skipping is a failure too: this tree has
// every module the scenarios import. At most one child per available core runs at a time: starting every
// child at once only oversubscribes a small runner, and the file's time then grows with the scenario count. The journal-*
// scenarios are left to test/bench-journal-write.test.ts, which runs each at smoke size and asserts
// its counts: running them here as well added four more children to a file that, on a two-core runner,
// already sits at about 70% of the suite's 10 s per-file timeout (the unloaded Linux times are in the commit).
const JOURNAL_PREFIX = "journal-";
test("every bench scenario runs to completion on this tree (smoke sizes)", async () => {
  const names = readdirSync(realScenarios)
    .filter((f) => f.endsWith(".ts") && !f.startsWith(JOURNAL_PREFIX))
    .map((f) => f.slice(0, -3));
  assert.ok(names.length > 0, `no scenarios found in ${realScenarios}`);
  const outcomes = await mapPool(names, availableParallelism(), async (name) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [childScript, "--scenario", name, "--tree", repo, "--smoke"],
      { encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
    const line = stdout.split("\n").find((l) => l.startsWith("BENCH_RESULT "));
    assert.ok(line, `${name}: no BENCH_RESULT line\n${stdout}`);
    return { name, out: JSON.parse(line.slice("BENCH_RESULT ".length)) };
  });
  for (const { name, out } of outcomes) {
    assert.equal(out.ok, true, `${name} failed:\n${out.error}`);
    assert.equal(out.result.skipped, undefined, `${name} skipped: ${out.result.skipped}`);
    assert.ok(out.result.units > 0, `${name} measured no units`);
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

// The status-cost scenarios exist to count which files the tracker reads; a scenario that counted
// nothing would pass the smoke test above and compare nothing.
test("the status-cost scenarios count the state, record and processed reads they exist to compare", async () => {
  const expected: Record<string, string[]> = {
    "status-scan-idle": ["read.state"],
    "status-reload-burst": ["read.state", "read.record", "read.processed"],
    "status-reload-records": ["read.state", "read.record", "read.processed"],
  };
  for (const [name, counters] of Object.entries(expected)) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [childScript, "--scenario", name, "--tree", repo, "--smoke"],
      { encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
    const line = stdout.split("\n").find((l) => l.startsWith("BENCH_RESULT "));
    assert.ok(line, `${name}: no BENCH_RESULT line\n${stdout}`);
    const out = JSON.parse(line.slice("BENCH_RESULT ".length));
    assert.equal(out.ok, true, `${name} failed:\n${out.error}`);
    for (const counter of counters)
      assert.ok(out.result.counters[counter] > 0, `${name}: ${counter} is zero\n${line}`);
    assert.ok(out.result.wallMs > 0, `${name}: no wall time reported`);
  }
});
