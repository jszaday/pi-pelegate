// The report of the journal-sparse-* scenarios over a grid of tree sizes and modes (issue #275):
// each cell runs `--runs` times, each run a fresh child process (child.ts), and the tables give the
// median over runs with the spread (max minus min) of every figure. The runs go round-robin over
// the cells (every cell's first run, then every cell's second, ...), so a drift in the host's load
// spreads over all cells instead of biasing the ones run last.
//   node scripts/bench/sparse-history-report.ts --tree DIR [--node BIN] [--idle 0,256,1024]
//     [--modes own] [--detectors poll,watch] [--runs 5] [--params JSON] [--out FILE]
// --modes: `own` (the default) runs the tree's own discovery mode; `scan` or `journal` runs that
// mode where the tree has it and reports n/a where it does not (sparse-history-world.ts; this tree
// has only journal since #320).
// --params is merged into every cell's PELEGATE_BENCH_SPARSE (for example
// {"records":50,"active":4}); --out appends one JSON line per run. The scaling lines fit each
// counter against the idle mailbox count with the smallest and largest sizes and show what that
// line predicts at the sizes between, so linear growth (the walk today) reads as predicted equal to
// measured.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { PARAMS_ENV, sparseParams } from "./sparse-history-world.ts";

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
const idleFlag = flag("idle", "0,256,1024");
const idles = idleFlag.split(",").map(Number);
if (idles.some((n) => !Number.isInteger(n) || n < 0))
  throw new Error(
    `sparse-history-report.ts: --idle ${idleFlag} is not a list of whole numbers >= 0; give one such as 0,256,1024`,
  );
if (new Set(idles).size !== idles.length)
  throw new Error(
    `sparse-history-report.ts: --idle ${idleFlag} names a size twice; give each size once, such as 0,256,1024`,
  );
const modes = flag("modes", "own").split(",");
const detectors = flag("detectors", "poll,watch").split(",");
const runsFlag = flag("runs", "5");
const runs = Number(runsFlag);
if (!Number.isInteger(runs) || runs < 1)
  throw new Error(
    `sparse-history-report.ts: --runs ${runsFlag} is not a whole number >= 1; give one such as 5`,
  );
const paramsFlag = flag("params", "{}");
let extra: Record<string, unknown>;
try {
  extra = JSON.parse(paramsFlag) as Record<string, unknown>;
} catch (error) {
  throw new Error(
    `sparse-history-report.ts: --params is not JSON (${(error as Error).message}); give an object such as {"records":50}`,
    { cause: error },
  );
}
// The parameters every cell runs with (idle and mode aside), checked here so a bad --params fails
// before the first child, and shown in the report's header.
process.env[PARAMS_ENV] = JSON.stringify(extra);
const shared = sparseParams(false);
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
/** Fewest discovered writes for which a 99th percentile is more than the maximum under another name. */
const P99_MIN_N = 100;
/** The journal alerts' counters (journal-sparse-poll in journal mode). */
const ALERTS = ["unannounced", "unattributed", "alerts", "inactive"];

interface Run {
  units: number;
  counters: Record<string, number>;
  wallMs?: number;
  info: {
    params: Record<string, unknown>;
    missed: { state: number; record: number };
    alerts?: Record<string, number>;
    latencyMs: Record<
      string,
      { n: number; p50?: number; p90?: number; p99?: number; max?: number }
    >;
  };
}

function runOnce(detector: string, mode: string, idle: number): Run | { skipped: string } {
  const params = { ...extra, ...(mode === "own" ? {} : { mode }), idle };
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
  `Parameters: ${shared.records} records per finished agent, ${shared.foreignIdle} foreign finished agents, ${shared.active} active agents (${shared.unannounced} without a journal), seed ${shared.seed}. Poll: window ${shared.windowMs} ms of owner time after a warm-up of ${shared.warmupMs} ms, tick ${shared.tickMs} ms, each active agent writing its state every ${shared.stateEveryMs} ms and an owner message every ${shared.messageEveryMs} ms from the warm-up's start. Watch: ${shared.samples} writes, timeout ${shared.timeoutMs} ms. Given: ${JSON.stringify(extra)}.\n`,
);
console.log(
  "Figures: median over runs, ±spread (max minus min) when runs differ. Poll counters repeat, apart from a few extra state reads per run on large trees; wall time, latency in real ms and the watch counters (fs.watch may report one change as one event or several) are not. Poll counters per tick grow with elapsed owner time (the active mailboxes keep every message), so compare reports only at identical parameters; history's cost is the slope per idle mailbox below.\n",
);
// Every cell's runs, taken round-robin over the cells; a cell the tree cannot run is reported once.
const cells = detectors.flatMap((detector) =>
  modes.flatMap((mode) => idles.map((idle) => ({ detector, mode, idle }))),
);
const resultsOf = new Map<string, Run[]>();
const skipped = new Set<string>();
for (let r = 0; r < runs; r++) {
  for (const { detector, mode, idle } of cells) {
    const key = `${detector}/${mode}/${idle}`;
    if (skipped.has(key)) continue;
    const one = runOnce(detector, mode, idle);
    if ("skipped" in one) {
      console.log(`journal-sparse-${detector} ${mode} idle=${idle}: n/a (${one.skipped})`);
      skipped.add(key);
      continue;
    }
    resultsOf.set(key, [...(resultsOf.get(key) ?? []), one]);
  }
}
for (const detector of detectors) {
  const results = new Map<string, Run[]>();
  for (const mode of modes)
    for (const idle of idles) {
      const list = resultsOf.get(`${detector}/${mode}/${idle}`);
      if (list !== undefined) results.set(`${mode}/${idle}`, list);
    }
  const unit = detector === "poll" ? "owner tick" : "write";
  console.log(`\n## journal-sparse-${detector} (per ${unit})\n`);
  if (detector === "watch")
    console.log(
      `Counters: the owner's work over one span, from the first write to the end of the last follow-up (each write's discovery, then the processed mark or the shown state and the status reload it arms), divided by the writes. In scan mode that is the event-driven walk per write; in journal mode it includes the follower polls that found each write.\n`,
    );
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
  const bound =
    detector === "poll"
      ? `within the settle after the window (${shared.settleMs === undefined ? "mailbox.watchFallbackPollMaxMs + mailbox.noticeCoalesceMs + ui.statusReloadCoalesceMs" : `${shared.settleMs} ms`} of owner time)`
      : `within timeoutMs (${shared.timeoutMs} ms) of its write`;
  console.log(
    `\nWrite-to-discovery latency, ${unitWord}, over the writes discovered (n per kind); p99 is shown only when n >= ${P99_MIN_N}, max always. A state write counts as discovered when the status view shows its usage or a higher one, so a superseded write takes the later write's latency. missed: writes not discovered ${bound}, not writes never discovered. Journal alert counters (journal-sparse-poll in journal mode) are totals per run.\n`,
  );
  const lhead = [
    "mode",
    "idle",
    "state n",
    "p50",
    "p90",
    "p99",
    "max",
    "record n",
    "p50",
    "p90",
    "p99",
    "max",
    "missed",
    ...ALERTS,
  ];
  console.log(`| ${lhead.join(" | ")} |`);
  console.log(`| ${lhead.map(() => "---").join(" | ")} |`);
  for (const [key, list] of results) {
    const [mode, idle] = key.split("/");
    const lat = (kind: string) => {
      const of = (q: "n" | "p50" | "p90" | "p99" | "max") =>
        cell(list.map((r) => r.info.latencyMs[kind]?.[q]));
      const fewest = Math.min(...list.map((r) => r.info.latencyMs[kind]?.n ?? 0));
      return [of("n"), of("p50"), of("p90"), fewest >= P99_MIN_N ? of("p99") : "-", of("max")];
    };
    const row = [
      mode!,
      idle!,
      ...lat("state"),
      ...lat("record"),
      cell(list.map((r) => r.info.missed.state + r.info.missed.record)),
      ...ALERTS.map((s) =>
        list.some((r) => r.info.alerts === undefined)
          ? "-"
          : cell(list.map((r) => r.info.alerts?.[s] ?? 0)),
      ),
    ];
    console.log(`| ${row.join(" | ")} |`);
  }
  if (idles.length >= 2) {
    const lo = Math.min(...idles);
    const hi = Math.max(...idles);
    const terms =
      detector === "poll"
        ? "its intercept (the owner's work without history, which grows with elapsed owner time, warm-up plus window, as the active mailboxes keep every message) and its slope per idle mailbox (the history-proportional figure, nearly independent of the window: within 3 percent from 15 s to 120 s)"
        : "its intercept (the owner's work per write without history) and its slope per idle mailbox (the history-proportional figure per write)";
    console.log(
      `\nScaling against idle mailboxes: a line through idle=${lo} and idle=${hi}, as ${terms}, then predicted/measured at the sizes between:\n`,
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
        const intercept = a - slope * lo;
        console.log(
          `- ${mode} ${name}: intercept ${fmt(intercept)}, slope ${slope.toFixed(3)} per idle mailbox${mids.length > 0 ? `; ${mids.join(", ")}` : ""}`,
        );
      }
    }
  }
}
