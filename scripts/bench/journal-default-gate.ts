// The gate on journal.mode's default (#281; docs/design-mailbox-journal.md section 12.6, amended
// by slice 6's reopen trigger and by the #281 review): the default leaves `scan` only if the
// read-side saving per owner second of journal mode exceeds the write cost of announcing at the
// workload's write rate, on the same host, on every Node version measured. Absolute, in host
// milliseconds per owner second, so a large ratio on a small cost cannot hide a larger write cost:
//   saving_i = (scan wall - journal wall) / owner ticks, run i of journal-sparse-poll at the same
//              parameters (a paired run: the two children run back to back; a tick is one owner
//              second, mailbox.watchFallbackPollMs)
//   cost_i   = burst wall per write with the notifier - the same without it, run i of
//              journal-write-burst (PELEGATE_BENCH_JOURNAL real against none on this tree)
//   rate_i   = store writes per owner second in the journal run's window (its active agents' state
//              writes and owner messages)
//   D_i      = saving_i - cost_i x rate_i
//   pass         min(D) > 0 and median(D) > spread(D), spread = max minus min over the runs
//   fail         median(D) <= 0
//   inconclusive otherwise
// n >= 10 (section 13, slice 6). The negative control replaces the notifier with one whose every
// notice also sleeps SLOW_NOTICE_MS (PELEGATE_BENCH_JOURNAL slow, journal-write-world.ts), paired
// with the same run's baseline: at the workload's rate that exceeds the saving, so the gate must
// judge the control a fail, or it cannot fail on the write side and proves nothing. The owner's
// metadata calls per tick are printed beside the walls: they do not depend on the host's load, so
// they show whether a wide wall spread hides a real change.
//   node scripts/bench/journal-default-gate.ts --tree DIR [--node BIN] [--runs 10] [--idle 256]
//     [--out FILE]
// --out appends one JSON line per child run. The rule itself is in default-gate-rule.ts.
// TODO(#320): the saving is measured against a `scan`-mode owner; before `scan` is removed, freeze
// this gate (record that its verdict stands for the release that dropped `scan`) or re-base it on a
// baseline that still exists, such as the parent release's owner, or it can no longer run.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { gateVerdict, median, spread } from "./default-gate-rule.ts";
import { PARAMS_ENV } from "./sparse-history-world.ts";

const args = process.argv.slice(2);
const flag = (name: string, fallback?: string): string => {
  const i = args.indexOf(`--${name}`);
  const value = i < 0 ? fallback : args[i + 1];
  if (value === undefined)
    throw new Error(`journal-default-gate.ts needs --${name}; see the usage in its header`);
  return value;
};
const tree = resolve(flag("tree"));
const nodeBin = flag("node", process.execPath);
const runs = Number(flag("runs", "10"));
const idle = Number(flag("idle", "256"));
const out = args.includes("--out") ? resolve(flag("out")) : undefined;
if (!Number.isInteger(runs) || runs < 1)
  throw new Error(`journal-default-gate.ts: --runs must be a whole number >= 1; give 10`);
if (!Number.isInteger(idle) || idle < 0)
  throw new Error(`journal-default-gate.ts: --idle must be a whole number >= 0; give 256`);

/** Bench parameters, not product settings: one reconcile interval at the shipped journal.reconcileMs. */
const WINDOW_MS = 60_000;
/** One owner tick of journal-sparse-poll, in owner seconds. */
const TICK_S = 1;
/** A child at 1024 idle mailboxes takes about a minute on a loaded host; far past that is a hang. */
const CHILD_TIMEOUT_MS = 600_000;

interface Result {
  units: number;
  wallMs: number;
  counters: Record<string, number>;
  info?: {
    writes?: number;
    inWindow?: { state: number; record: number };
    alerts?: Record<string, number>;
  };
}

function child(scenario: string, env: Record<string, string>): Result {
  const run = spawnSync(
    nodeBin,
    [join(import.meta.dirname, "child.ts"), "--scenario", scenario, "--tree", tree],
    {
      encoding: "utf8",
      timeout: CHILD_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...env },
    },
  );
  const line = run.stdout.split("\n").find((l) => l.startsWith("BENCH_RESULT "));
  if (line === undefined)
    throw new Error(
      `${scenario} ${JSON.stringify(env)} gave no result (exit ${String(run.status)}): ${run.stderr.slice(-1500)}`,
    );
  const parsed = JSON.parse(line.slice("BENCH_RESULT ".length));
  if (!parsed.ok) throw new Error(`${scenario} ${JSON.stringify(env)} threw: ${parsed.error}`);
  if (parsed.result.skipped !== undefined)
    throw new Error(`${scenario} ${JSON.stringify(env)} skipped: ${parsed.result.skipped}`);
  if (out !== undefined)
    appendFileSync(
      out,
      `${JSON.stringify({ node: nodeBin, scenario, env, load1: loadavg()[0], result: parsed.result })}\n`,
    );
  return parsed.result as Result;
}

const sparse = (params: Record<string, unknown>): Result =>
  child("journal-sparse-poll", {
    [PARAMS_ENV]: JSON.stringify({ idle, windowMs: WINDOW_MS, ...params }),
  });
const burst = (mode: string): Result =>
  child("journal-write-burst", { PELEGATE_BENCH_JOURNAL: mode });
const perTick = (r: Result): number => r.wallMs / r.units / TICK_S;
const perWrite = (r: Result): number => {
  const writes = r.info?.writes;
  if (writes === undefined || writes <= 0)
    throw new Error("journal-default-gate: journal-write-burst reported no write count");
  return r.wallMs / writes;
};
const writesPerSecond = (r: Result): number => {
  const w = r.info?.inWindow;
  if (w === undefined)
    throw new Error("journal-default-gate: journal-sparse-poll reported no window writes");
  return (w.state + w.record) / (WINDOW_MS / 1000);
};
const metaPerTick = (r: Result): number => (r.counters.metaOps ?? 0) / r.units;

const verdict = (d: number[]): string => {
  const v = gateVerdict(d);
  return v === "inconclusive" ? "inconclusive (spread too wide)" : v;
};

const saving: number[] = [];
const cost: number[] = [];
const slowCost: number[] = [];
const rate: number[] = [];
const D: number[] = [];
const C: number[] = [];
const meta = { scan: [] as number[], journal: [] as number[] };
const loads: number[] = [];
for (let i = 0; i < runs; i++) {
  loads.push(loadavg()[0]!);
  // Each pair back to back, alternating which side runs first, so a drift in load hits both.
  const first = i % 2 === 0;
  const pair = (a: () => Result, b: () => Result): [Result, Result] => {
    if (first) {
      const x = a();
      return [x, b()];
    }
    const y = b();
    return [a(), y];
  };
  const [scan, journal] = pair(
    () => sparse({ mode: "scan" }),
    () => sparse({ mode: "journal" }),
  );
  if ((journal.info?.alerts?.alerts ?? 0) !== 0)
    throw new Error("journal-default-gate: the journal run alerted with every writer announcing");
  const [real, none] = pair(
    () => burst("real"),
    () => burst("none"),
  );
  const slow = burst("slow");
  saving.push(perTick(scan) - perTick(journal));
  rate.push(writesPerSecond(journal));
  cost.push(perWrite(real) - perWrite(none));
  slowCost.push(perWrite(slow) - perWrite(none));
  D.push(saving.at(-1)! - cost.at(-1)! * rate.at(-1)!);
  C.push(saving.at(-1)! - slowCost.at(-1)! * rate.at(-1)!);
  meta.scan.push(metaPerTick(scan));
  meta.journal.push(metaPerTick(journal));
  process.stderr.write(
    `run ${i + 1}/${runs}: saving ${saving.at(-1)!.toFixed(2)} ms/s, cost ${cost.at(-1)!.toFixed(4)} ms/write x ${rate.at(-1)!.toFixed(2)} writes/s, D ${D.at(-1)!.toFixed(2)}, control D ${C.at(-1)!.toFixed(2)}\n`,
  );
}

const row = (name: string, v: number[], digits = 2): string =>
  `${name}: median ${median(v).toFixed(digits)}, spread ${spread(v).toFixed(digits)}, min ${Math.min(...v).toFixed(digits)}, n ${v.length}, runs ${v.map((x) => x.toFixed(digits)).join(" ")}`;
console.log(
  `node ${spawnSync(nodeBin, ["--version"], { encoding: "utf8" }).stdout.trim()}, idle ${idle}, window ${WINDOW_MS} ms, load1 ${Math.min(...loads).toFixed(2)} to ${Math.max(...loads).toFixed(2)}`,
);
console.log(row("saving (host ms per owner s)", saving));
console.log(row("cost (host ms per write)", cost, 4));
console.log(row("rate (writes per owner s)", rate));
console.log(row("D = saving - cost x rate (host ms per owner s)", D));
console.log(row("control D (slow notices)", C));
console.log(
  median(cost) > 0
    ? `break-even write rate at the medians: ${(median(saving) / median(cost)).toFixed(0)} writes per owner s`
    : "break-even write rate at the medians: none (the median write cost is not above zero)",
);
console.log(
  `metadata calls per tick (median): scan ${median(meta.scan).toFixed(1)}, journal ${median(meta.journal).toFixed(1)}`,
);
const gate = verdict(D);
const neg = verdict(C);
console.log(`gate: ${gate}`);
console.log(
  `control: ${neg}${neg === "fail" ? " (as it must)" : " (THE GATE CANNOT FAIL ON THE WRITE SIDE: do not trust the result above)"}`,
);
