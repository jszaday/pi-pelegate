// Counter-first performance regression check between two checkouts of the repository.
//   npm run bench -- --base TREE_A --head TREE_B [--out FILE] [--scenario NAME] [--no-timing]
//   npm run bench -- --tree TREE            (single tree: print counters per unit of work)
// Each scenario runs once per tree in a fresh child process (scenarios/NAME.ts via child.ts), so fs
// counters and module caches never mix. Work counters are the verdict; timing (timing.ts, when
// present) only confirms, and a scenario's latencies are judged only far outside their spread
// (verdict.ts). Exit 0 when nothing regressed, 1 when a regression is flagged, 2 on a
// usage error or any failure to run (a crash never reads as a regression).
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  compare,
  compareLatency,
  FLOOR,
  LATENCY_FLOOR_MS,
  type LatencySpread,
  perUnit,
  type ScenarioRun,
  spread,
  TOLERANCE,
} from "./verdict.ts";

const CHILD_TIMEOUT_MS = 120_000;
/** Column width of counter and step names. */
const NAME_WIDTH = 18;
const USAGE =
  "usage: npm run bench -- --base TREE_A --head TREE_B [--out FILE] [--scenario NAME] [--scenarios DIR] [--no-timing]\n   or: npm run bench -- --tree TREE\nEach TREE is a path to a checkout of any commit; fix the arguments and rerun.";
const VALUE_FLAGS = new Set(["tree", "base", "head", "out", "scenario", "scenarios"]);
const BOOL_FLAGS = new Set(["no-timing"]);

type Outcome = ScenarioRun | { skipped: string };
interface TimingRow {
  name: string;
  baseMs: number;
  headMs: number;
  ratio: number;
  flagged: boolean;
  reps: number;
}

const here = import.meta.dirname;
const args = process.argv.slice(2);
const fail = (message: string): never => {
  console.error(message);
  process.exit(2);
};
const parseArgs = (argv: string[]): { values: Map<string, string>; bools: Set<string> } => {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--discovery" || arg.startsWith("--discovery=")) {
      fail(
        `unknown option ${arg.split("=", 1)[0]}; scripts/bench/run.ts does not accept --discovery. Use scripts/bench/discovery-grid.ts or scripts/bench/child.ts for sized runs.\n${USAGE}`,
      );
    }
    if (!arg.startsWith("--")) {
      fail(`unexpected argument ${arg}.\n${USAGE}`);
    }
    const eq = arg.indexOf("=");
    const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
    if (values.has(name) || bools.has(name)) {
      fail(`option --${name} was given twice; pass it once.\n${USAGE}`);
    }
    if (BOOL_FLAGS.has(name)) {
      if (eq >= 0) fail(`option --${name} does not take a value.\n${USAGE}`);
      bools.add(name);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      fail(`unknown option --${name}.\n${USAGE}`);
    }
    if (eq >= 0) {
      const val = arg.slice(eq + 1);
      if (val === "") fail(`option --${name} requires a value.\n${USAGE}`);
      values.set(name, val);
    } else {
      const next = argv[i + 1];
      if (next === undefined || next === "" || next.startsWith("--")) {
        fail(`option --${name} requires a value.\n${USAGE}`);
      }
      values.set(name, next);
      i += 1;
    }
  }
  return { values, bools };
};
const parsed = parseArgs(args);
const flag = (name: string): string | undefined => parsed.values.get(name);
// Temp directories of the running children; removed when a child ends and, as a backstop, on exit.
const tempDirs = new Set<string>();
const removeTempDirs = (): void => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
};
process.on("exit", removeTempDirs);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

const treeArg = flag("tree");
const baseArg = flag("base");
const headArg = flag("head");
if (treeArg === undefined && (baseArg === undefined || headArg === undefined)) {
  fail(USAGE);
}
const trees = [treeArg, baseArg, headArg]
  .filter((t): t is string => t !== undefined)
  .map((t) => resolve(t));
for (const tree of trees) {
  if (!existsSync(join(tree, "packages/pelegate/src")))
    fail(
      `${tree} is not a pelegate checkout (no packages/pelegate/src); pass the repository root of a checkout.`,
    );
}

const only = flag("scenario");
const scenariosDir = resolve(flag("scenarios") ?? join(here, "scenarios"));
const names = readdirSync(scenariosDir)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => f.slice(0, -3))
  .filter((n) => only === undefined || n === only)
  .sort();
if (names.length === 0)
  fail(`no scenario matches ${only ?? "(any)"}; list ${scenariosDir} for the names.`);

function runChild(scenario: string, tree: string): Outcome {
  const tmp = mkdtempSync(join(tmpdir(), "pelegate-bench-"));
  tempDirs.add(tmp);
  const out = spawnSync(
    process.execPath,
    [
      join(here, "child.ts"),
      "--scenario",
      scenario,
      "--tree",
      tree,
      "--scenarios",
      scenariosDir,
      "--tmp",
      tmp,
    ],
    {
      encoding: "utf8",
      timeout: CHILD_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  rmSync(tmp, { recursive: true, force: true });
  tempDirs.delete(tmp);
  const line = out.stdout.split("\n").find((l) => l.startsWith("BENCH_RESULT "));
  if (line === undefined) {
    return fail(
      `scenario ${scenario} produced no result on ${tree} (exit ${String(out.status)}, signal ${String(out.signal)}${out.error === undefined ? "" : `, ${out.error.message}`}):\n${out.stderr.slice(-2000)}\nRun node scripts/bench/child.ts --scenario ${scenario} --tree ${tree} to see the failure; a timeout means the scenario hung.`,
    );
  }
  const parsed = JSON.parse(line.slice("BENCH_RESULT ".length));
  if (!parsed.ok) return fail(`scenario ${scenario} threw on ${tree}:\n${parsed.error}`);
  return parsed.result as Outcome;
}

const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(2));
/** The median and the quartiles, which `compareLatency` judges; the `--out` JSON has the extremes too. */
const fmtSpread = (s: LatencySpread | undefined): string =>
  s === undefined ? "-" : `${s.median.toFixed(0)} [${s.q1.toFixed(0)}-${s.q3.toFixed(0)}] n=${s.n}`;

async function main(): Promise<void> {
  const started = Date.now();
  const results: Record<string, unknown>[] = [];
  let flagged = false;
  const note = (text: string): void => console.log(text);
  note(
    `node ${process.version}; counters are per unit of work; regression = head above base by more than max(${TOLERANCE * 100}% of base, ${FLOOR})\n`,
  );

  for (const name of names) {
    const unit = (await import(pathToFileURL(join(scenariosDir, `${name}.ts`)).href)).default
      .unit as string;
    if (treeArg !== undefined) {
      const r = runChild(name, trees[0]!);
      note(`== ${name} (per ${unit})`);
      if ("skipped" in r) note(`  n/a: ${r.skipped}`);
      else
        for (const [k, v] of Object.entries(perUnit(r)).sort())
          note(`  ${k.padEnd(NAME_WIDTH)} ${fmt(v)}`);
      if (!("skipped" in r) && r.wallMs !== undefined)
        note(`  ${"wall ms".padEnd(NAME_WIDTH)} ${fmt(r.wallMs / r.units)} (shown, not judged)`);
      if (!("skipped" in r))
        for (const [step, samples] of Object.entries(r.latencyMs ?? {}).sort())
          note(`  ${`${step} ms`.padEnd(NAME_WIDTH)} ${fmtSpread(spread(samples))}`);
      results.push({ scenario: name, unit, tree: treeArg, outcome: r });
      continue;
    }
    const base = runChild(name, trees[0]!);
    const head = runChild(name, trees[1]!);
    note(`== ${name} (per ${unit})`);
    if ("skipped" in base || "skipped" in head) {
      const why =
        "skipped" in base
          ? `base: ${base.skipped}`
          : `head: ${(head as { skipped: string }).skipped}`;
      note(`  n/a: ${why}`);
      results.push({ scenario: name, unit, rows: [], skipped: why });
      continue;
    }
    const rows = compare(base, head);
    note(
      `  ${"counter".padEnd(NAME_WIDTH)} ${"base".padStart(9)} ${"head".padStart(9)} ${"ratio".padStart(7)}  verdict`,
    );
    for (const r of rows) {
      if (r.base === 0 && r.head === 0) continue;
      const ratio = r.ratio === null ? (r.head === 0 ? "-" : "inf") : r.ratio.toFixed(2);
      note(
        `  ${r.counter.padEnd(NAME_WIDTH)} ${fmt(r.base).padStart(9)} ${fmt(r.head).padStart(9)} ${ratio.padStart(7)}  ${r.verdict}`,
      );
    }
    if (base.wallMs !== undefined && head.wallMs !== undefined) {
      const [b, h] = [base.wallMs / base.units, head.wallMs / head.units];
      note(
        `  ${"wall ms".padEnd(NAME_WIDTH)} ${fmt(b).padStart(9)} ${fmt(h).padStart(9)} ${(b === 0 ? "-" : (h / b).toFixed(2)).padStart(7)}  shown, not judged`,
      );
    }
    const latency = compareLatency(base, head);
    if (latency.length > 0)
      note(
        `  latency, ms: median [lower-upper quartile]; flagged when head's lower quartile is above base's upper quartile by more than max(${TOLERANCE * 100}% of base, ${LATENCY_FLOOR_MS} ms)`,
      );
    for (const l of latency)
      note(
        `  ${l.step.padEnd(NAME_WIDTH)} ${fmtSpread(l.base).padStart(22)} ${fmtSpread(l.head).padStart(22)}  ${l.verdict}`,
      );
    const bad = [
      ...rows.filter((r) => r.verdict === "REGRESSION").map((r) => r.counter),
      ...latency.filter((l) => l.verdict === "REGRESSION").map((l) => `latency.${l.step}`),
    ];
    if (bad.length > 0) flagged = true;
    results.push({
      scenario: name,
      unit,
      rows,
      ...(latency.length > 0 ? { latency } : {}),
      flagged: bad,
    });
  }

  let timing: TimingRow[] | undefined;
  const timingFile = join(here, "timing.ts");
  if (treeArg === undefined && !parsed.bools.has("no-timing") && existsSync(timingFile)) {
    const mod = await import(pathToFileURL(timingFile).href);
    timing = (await mod.default({ baseTree: trees[0]!, headTree: trees[1]! })) as TimingRow[];
    note("\n== timing (confirmatory; base and head interleaved in this process tree)");
    for (const t of timing) {
      note(
        `  ${t.name.padEnd(24)} base ${fmt(t.baseMs)} ms  head ${fmt(t.headMs)} ms  ratio ${t.ratio.toFixed(2)}  reps ${t.reps}  ${t.flagged ? "REGRESSION" : "ok"}`,
      );
      if (t.flagged) flagged = true;
    }
  }

  const wallMs = Date.now() - started;
  note(
    `\n${flagged ? "REGRESSION flagged" : "no regression flagged"} (wall ${(wallMs / 1000).toFixed(1)} s)`,
  );
  const outFile = flag("out");
  if (outFile !== undefined) {
    writeFileSync(
      outFile,
      JSON.stringify(
        {
          node: process.version,
          base: baseArg,
          head: headArg,
          tolerance: TOLERANCE,
          floor: FLOOR,
          latencyFloorMs: LATENCY_FLOOR_MS,
          wallMs,
          flagged,
          scenarios: results,
          timing,
        },
        null,
        2,
      ),
    );
  }
  process.exit(flagged ? 1 : 0);
}

await main().catch((error: unknown) => {
  fail(
    `bench failed before it could give a verdict: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\nThis is a failure to run, not a regression; fix the cause and rerun.`,
  );
});
