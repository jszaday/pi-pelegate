// Runs the discovery-* scenarios over a grid of store shapes and writes one JSON line per
// (cell, pass) to --out/raw.jsonl; discovery-report.ts turns that into tables (issue #243).
//   node scripts/bench/discovery-grid.ts --tree DIR --out DIR [--node BIN] [--groups mixed,allown] [--only PASS] [--limit-s 60]
// A cell is a store shape: M mailboxes, O of them in the session's scope, R retained records each.
// Phase 1 of a (cell, pass) runs at delay 0 and gives the counters; phase 2 repeats it at each
// metadata delay whose estimated cost (metaOps x delay x reps) fits --limit-s, so a stall in one cell
// cannot hide the others. Each child has a hard timeout; a timeout is recorded, not retried.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildRoot, type DiscoveryParams, loadModules } from "./discovery-lib.ts";

const args = process.argv.slice(2);
const flag = (n: string, d?: string): string => {
  const i = args.indexOf(`--${n}`);
  const v = i < 0 ? d : args[i + 1];
  if (v === undefined) throw new Error(`discovery-grid.ts needs --${n}`);
  return v;
};
const tree = resolve(flag("tree"));
const out = resolve(flag("out"));
const nodeBin = flag("node", process.execPath);
const groups = flag("groups", "mixed,allown").split(",");
const only = args.includes("--only") ? flag("only") : undefined;
const limitMs = Number(flag("limit-s", "60")) * 1000;
const REPS0 = 7;
const REPS_DELAY = 5;
const DELAYS = [0.2, 1];
const CHILD_TIMEOUT_MS = 170_000;
const MAX_FILES = 130_000;
const here = import.meta.dirname;

const PASSES: { scenario: string; pass: string; rooted: boolean }[] = [
  { scenario: "discovery-poll-tick", pass: "poll", rooted: true },
  { scenario: "discovery-poll-tick", pass: "poll-relist", rooted: true },
  { scenario: "discovery-scoped-scan", pass: "scan-cached", rooted: true },
  { scenario: "discovery-scoped-scan", pass: "scan-fresh", rooted: true },
  { scenario: "discovery-cold-learn", pass: "cold-index", rooted: true },
  { scenario: "discovery-cold-learn", pass: "cold-noindex", rooted: true },
  { scenario: "discovery-status-reload", pass: "reload-idle", rooted: false },
  { scenario: "discovery-status-reload", pass: "reload-1change", rooted: false },
];

interface Cell {
  group: string;
  mailboxes: number;
  own: number;
  records: number;
  foreignRecords: number;
}
const cells: Cell[] = [];
const cell = (group: string, mailboxes: number, own: number, records: number): void => {
  cells.push({
    group,
    mailboxes,
    own,
    records,
    foreignRecords: mailboxes * records <= MAX_FILES ? records : 0,
  });
};
if (groups.includes("mixed"))
  for (const m of [8, 64, 256, 1024])
    for (const r of [0, 50, 500]) cell("mixed", m, Math.min(8, m), r);
if (groups.includes("tiny")) cell("tiny", 24, 6, 5);
if (groups.includes("allown"))
  for (const [m, r] of [
    [64, 0],
    [64, 50],
    [256, 0],
    [256, 50],
    [256, 500],
    [1024, 0],
    [1024, 50],
  ] as const)
    cell("allown", m, m, r);

mkdirSync(out, { recursive: true });
const rawFile = join(out, "raw.jsonl");
const record = (line: unknown): void => appendFileSync(rawFile, `${JSON.stringify(line)}\n`);

function child(
  scenario: string,
  p: Partial<DiscoveryParams>,
  tmp: string,
): { result?: any; error?: string; elapsedMs: number } {
  const started = Date.now();
  const run = spawnSync(
    nodeBin,
    [
      join(here, "child.ts"),
      "--scenario",
      scenario,
      "--tree",
      tree,
      "--tmp",
      tmp,
      "--discovery",
      JSON.stringify(p),
    ],
    { encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 },
  );
  const line = run.stdout.split("\n").find((l) => l.startsWith("BENCH_RESULT "));
  const elapsedMs = Date.now() - started;
  if (line === undefined)
    return {
      error: `no result (exit ${run.status}, signal ${run.signal}); stderr: ${run.stderr.slice(-500)}`,
      elapsedMs,
    };
  const parsed = JSON.parse(line.slice("BENCH_RESULT ".length));
  return parsed.ok
    ? { result: parsed.result, elapsedMs }
    : { error: parsed.error as string, elapsedMs };
}

const m = await loadModules(tree);
if ("skipped" in m) throw new Error(m.skipped);

for (const c of cells) {
  const base = {
    mailboxes: c.mailboxes,
    own: c.own,
    records: c.records,
    foreignRecords: c.foreignRecords,
  };
  const dir = mkdtempSync(join(tmpdir(), "discovery-cell-"));
  try {
    const t0 = Date.now();
    buildRoot(m, dir, { ...base, delays: [], reps: 0 });
    console.log(`built ${JSON.stringify(c)} in ${Date.now() - t0} ms`);
    for (const { scenario, pass, rooted } of PASSES) {
      if (only !== undefined && pass !== only) continue;
      const tmp = mkdtempSync(join(tmpdir(), "discovery-child-"));
      const p0: Partial<DiscoveryParams> = {
        ...base,
        pass,
        delays: [0],
        reps: REPS0,
        ...(rooted ? { root: dir } : {}),
      };
      const load0 = loadavg()[0];
      const first = child(scenario, p0, tmp);
      record({ cell: c, pass, phase: 1, load1: load0, node: process.version, ...first });
      console.log(
        `  ${pass}: ${first.error !== undefined ? "ERROR " + first.error.slice(0, 200) : "ok " + first.elapsedMs + " ms"}`,
      );
      if (first.error !== undefined || first.result.skipped !== undefined) {
        rmSync(tmp, { recursive: true, force: true });
        continue;
      }
      const ops = (first.result.counters.metaOps ?? 0) / first.result.units;
      const delays = DELAYS.filter((d) => ops * d * REPS_DELAY <= limitMs);
      const skipped = DELAYS.filter((d) => !delays.includes(d));
      if (skipped.length > 0)
        record({ cell: c, pass, phase: 2, skippedDelays: skipped, opsPerPass: ops });
      if (delays.length > 0) {
        const load2 = loadavg()[0];
        const second = child(scenario, { ...p0, delays, reps: REPS_DELAY }, tmp);
        record({ cell: c, pass, phase: 2, load1: load2, node: process.version, ...second });
        if (second.error !== undefined)
          console.log(`  ${pass} delays: ERROR ${second.error.slice(0, 200)}`);
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log("grid done");
