// The report of the journal-sparse-* scenarios over a grid of tree sizes and modes (issue #275): each
// cell runs `--runs` times, each run a fresh child process (child.ts), and the tables give the median
// over runs with the spread (max minus min) of every figure.
//   node scripts/bench/sparse-history-report.ts --tree DIR [--node BIN] [--idle 0,256,1024]
//     [--modes scan,shadow] [--detectors poll,watch] [--runs 5] [--params JSON] [--out FILE]
// --params is merged into every cell's PELEGATE_BENCH_SPARSE (for example {"records":50,"active":4});
// --out appends one JSON line per run. The scaling lines fit each counter against the idle mailbox
// count with the smallest and largest sizes and show what that line predicts at the sizes between,
// so linear growth (the walk today) reads as predicted equal to measured.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { PARAMS_ENV } from "./sparse-history-world.ts";

const args = process.argv.slice(2);
const flag = (name: string, fallback?: string): string => {
  const i = args.indexOf(`--${name}`);
  const value = i < 0 ? fallback : args[i + 1];
  if (value === undefined)
    throw new Error(`sparse-history-report.ts needs --${name}; see the usage in its header`);
  return value;
};
const tree = resolve(flag("tree"));
const nodeBin = flag("node", process.execPath);
const idles = flag("idle", "0,256,1024").split(",").map(Number);
const modes = flag("modes", "scan,shadow").split(",");
const detectors = flag("detectors", "poll,watch").split(",");
const runs = Number(flag("runs", "5"));
const extra = JSON.parse(flag("params", "{}")) as Record<string, unknown>;
const out = args.includes("--out") ? resolve(flag("out")) : undefined;
/** A cell at 1024 idle mailboxes takes about a minute on a loaded host; far past that is a hang. */
const CHILD_TIMEOUT_MS = 600_000;
const COUNTERS = [
  "metaOps",
  "readdirSync",
  "statSync",
  "openSync",
  "readFileSync",
  "read.state",
  "read.record",
  "read.processed",
  "writeSync",
];
const SHADOW = ["matched", "unannounced", "unattributed", "gaps", "pending"];

interface Run {
  units: number;
  counters: Record<string, number>;
  wallMs?: number;
  info: {
    latencyMs: Record<
      string,
      { n: number; p50?: number; p90?: number; p99?: number; max?: number }
    >;
  };
}

function runOnce(detector: string, mode: string, idle: number): Run | { skipped: string } {
  const params = { ...extra, mode, idle };
  const child = spawnSync(
    nodeBin,
    [
      join(import.meta.dirname, "child.ts"),
      "--scenario",
      `journal-sparse-${detector}`,
      "--tree",
      tree,
    ],
    {
      encoding: "utf8",
      timeout: CHILD_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, [PARAMS_ENV]: JSON.stringify(params) },
    },
  );
  const line = child.stdout.split("\n").find((l) => l.startsWith("BENCH_RESULT "));
  if (line === undefined)
    throw new Error(
      `journal-sparse-${detector} ${JSON.stringify(params)} gave no result (exit ${String(child.status)}, signal ${String(child.signal)}): ${child.stderr.slice(-1500)}`,
    );
  const parsed = JSON.parse(line.slice("BENCH_RESULT ".length));
  if (!parsed.ok)
    throw new Error(`journal-sparse-${detector} ${JSON.stringify(params)} threw: ${parsed.error}`);
  if (out !== undefined)
    appendFileSync(
      out,
      `${JSON.stringify({ node: nodeBin, detector, params, load1: loadavg()[0], result: parsed.result })}\n`,
    );
  return parsed.result;
}

const median = (v: number[]): number => {
  const s = [...v].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};
const fmt = (n: number): string =>
  Number.isInteger(n) ? String(n) : Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(2);
/** Median and, when runs differ, the spread. */
const cell = (values: (number | undefined)[]): string => {
  const v = values.filter((x): x is number => x !== undefined);
  if (v.length === 0) return "-";
  const spread = Math.max(...v) - Math.min(...v);
  return spread === 0 ? fmt(v[0]!) : `${fmt(median(v))} ±${fmt(spread)}`;
};

const version = spawnSync(nodeBin, ["--version"], { encoding: "utf8" }).stdout.trim();
console.log(
  `# journal-sparse report: node ${version}, ${runs} runs per cell, load ${loadavg()[0]!.toFixed(2)} at start\n`,
);
console.log(
  `Extra parameters: ${JSON.stringify(extra)}. Figures: median over runs, ±spread (max minus min) when runs differ.\n`,
);
for (const detector of detectors) {
  const results = new Map<string, Run[]>();
  for (const mode of modes) {
    for (const idle of idles) {
      const list: Run[] = [];
      for (let r = 0; r < runs; r++) {
        const one = runOnce(detector, mode, idle);
        if ("skipped" in one) {
          console.log(`journal-sparse-${detector} ${mode} idle=${idle}: n/a (${one.skipped})`);
          break;
        }
        list.push(one);
      }
      if (list.length > 0) results.set(`${mode}/${idle}`, list);
    }
  }
  const unit = detector === "poll" ? "owner tick" : "write";
  console.log(`\n## journal-sparse-${detector} (per ${unit})\n`);
  const head = ["mode", "idle", ...COUNTERS, ...(detector === "poll" ? ["wall ms"] : [])];
  console.log(`| ${head.join(" | ")} |`);
  console.log(`| ${head.map(() => "---").join(" | ")} |`);
  for (const [key, list] of results) {
    const [mode, idle] = key.split("/");
    const per = (name: string) => list.map((r) => (r.counters[name] ?? 0) / r.units);
    const row = [mode!, idle!, ...COUNTERS.map((c) => cell(per(c)))];
    if (detector === "poll") row.push(cell(list.map((r) => (r.wallMs ?? 0) / r.units)));
    console.log(`| ${row.join(" | ")} |`);
  }
  const unitWord = detector === "poll" ? "owner ms (fake clock)" : "ms (real clock)";
  console.log(
    `\nWrite-to-discovery latency, ${unitWord}; shadow counters are totals per run, missed are writes never discovered.\n`,
  );
  const lhead = [
    "mode",
    "idle",
    "state p50",
    "p90",
    "p99",
    "max",
    "record p50",
    "p90",
    "p99",
    "max",
    "missed",
    ...SHADOW,
  ];
  console.log(`| ${lhead.join(" | ")} |`);
  console.log(`| ${lhead.map(() => "---").join(" | ")} |`);
  for (const [key, list] of results) {
    const [mode, idle] = key.split("/");
    const lat = (kind: string, q: "p50" | "p90" | "p99" | "max") =>
      cell(list.map((r) => r.info.latencyMs[kind]?.[q]));
    const row = [
      mode!,
      idle!,
      ...(["p50", "p90", "p99", "max"] as const).map((q) => lat("state", q)),
      ...(["p50", "p90", "p99", "max"] as const).map((q) => lat("record", q)),
      cell(list.map((r) => (r.counters["missed.state"] ?? 0) + (r.counters["missed.record"] ?? 0))),
      ...SHADOW.map((s) =>
        mode === "scan" ? "-" : cell(list.map((r) => r.counters[`shadow.${s}`])),
      ),
    ];
    console.log(`| ${row.join(" | ")} |`);
  }
  if (idles.length >= 3) {
    const lo = Math.min(...idles);
    const hi = Math.max(...idles);
    console.log(
      `\nScaling against idle mailboxes (line through idle=${lo} and idle=${hi}; predicted/measured at the sizes between):\n`,
    );
    for (const mode of modes) {
      const at = (idle: number, name: string) => {
        const list = results.get(`${mode}/${idle}`);
        return list === undefined
          ? undefined
          : median(list.map((r) => (r.counters[name] ?? 0) / r.units));
      };
      for (const name of ["metaOps", "readdirSync", "statSync", "read.state"]) {
        const a = at(lo, name);
        const b = at(hi, name);
        if (a === undefined || b === undefined) continue;
        const slope = (b - a) / (hi - lo);
        const mids = idles
          .filter((i) => i !== lo && i !== hi)
          .map((i) => `${i}: ${fmt(a + slope * (i - lo))}/${fmt(at(i, name) ?? Number.NaN)}`);
        console.log(
          `- ${mode} ${name}: ${fmt(a)} + ${slope.toFixed(3)} per idle mailbox; ${mids.join(", ")}`,
        );
      }
    }
  }
}
