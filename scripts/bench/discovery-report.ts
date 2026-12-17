// Turns the raw.jsonl of discovery-grid.ts into Markdown tables (issue #243): per pass type, counters
// per pass, CPU and wall time (median, min-max) per delay, and a least-squares fit of the metadata-call
// count to the store's shape. Timings taken while the 1-minute load average was above --max-load are
// marked "disc." (discarded); counters do not depend on load and are always shown.
//   node scripts/bench/discovery-report.ts --raw FILE [--max-load 12]
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (n: string, d?: string): string => {
  const i = args.indexOf(`--${n}`);
  const v = i < 0 ? d : args[i + 1];
  if (v === undefined) throw new Error(`discovery-report.ts needs --${n}`);
  return v;
};
const maxLoad = Number(flag("max-load", "12"));
const rows = readFileSync(flag("raw"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l));

const median = (a: number[]): number => {
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const f = (n: number): string => (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));
const span = (a: number[]): string => `${f(median(a))} (${f(Math.min(...a))}-${f(Math.max(...a))})`;

interface Cell {
  group: string;
  mailboxes: number;
  own: number;
  records: number;
  foreignRecords: number;
}
const key = (c: Cell): string => `${c.group}/${c.mailboxes}/${c.own}/${c.records}`;
const passes = [...new Set(rows.map((r) => r.pass as string))];
const out: string[] = [];
const COUNTERS = [
  "metaOps",
  "readdirSync",
  "statSync",
  "lstatSync",
  "readFileSync",
  "jsonParse",
  "read.state",
  "read.record",
  "direntsListed",
  "watch",
];

/** Solves the normal equations of a least-squares fit with a tiny ridge; returns coefficients. */
function fit(xs: number[][], ys: number[]): number[] {
  const n = xs[0]!.length;
  const a = Array.from({ length: n }, (_, i) =>
    Array.from(
      { length: n },
      (_, j) => xs.reduce((s, x) => s + x[i]! * x[j]!, 0) + (i === j ? 1e-9 : 0),
    ),
  );
  const b = Array.from({ length: n }, (_, i) => xs.reduce((s, x, k) => s + x[i]! * ys[k]!, 0));
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(a[r]![i]!) > Math.abs(a[p]![i]!)) p = r;
    [a[i], a[p]] = [a[p]!, a[i]!];
    [b[i], b[p]] = [b[p]!, b[i]!];
    for (let r = i + 1; r < n; r++) {
      const k = a[r]![i]! / a[i]![i]!;
      for (let c = i; c < n; c++) a[r]![c]! -= k * a[i]![c]!;
      b[r]! -= k * b[i]!;
    }
  }
  const x = Array.from({ length: n }, () => 0);
  for (let i = n - 1; i >= 0; i--) {
    x[i] = (b[i]! - a[i]!.slice(i + 1).reduce((s, v, k) => s + v * x[i + 1 + k]!, 0)) / a[i]![i]!;
  }
  return x;
}

for (const pass of passes) {
  const p1 = rows.filter((r) => r.pass === pass && r.phase === 1 && r.result?.counters);
  const p2 = new Map<string, any>();
  const skipped = new Map<string, number[]>();
  for (const r of rows.filter((r) => r.pass === pass && r.phase === 2)) {
    if (r.skippedDelays) skipped.set(key(r.cell), r.skippedDelays);
    else if (r.result?.extra) p2.set(key(r.cell), r);
  }
  const errors = rows.filter((r) => r.pass === pass && r.error);
  out.push(`## ${pass}\n`);
  out.push(
    `Counters are per pass (the median rep; every rep of a cell had the same counts unless noted). CPU and wall in ms: median (min-max) over reps. "disc." = timing taken at 1-minute load above ${maxLoad}.\n`,
  );
  out.push(
    [
      "group",
      "M",
      "O",
      "R",
      "foreign R",
      ...COUNTERS,
      "CPU ms",
      "wall ms d=0",
      "wall ms d=0.2",
      "wall ms d=1",
      "load",
      "node",
    ]
      .join(" | ")
      .replace(/^/, "| ")
      .concat(" |"),
  );
  out.push("|" + " --- |".repeat(6 + COUNTERS.length + 6 - 1));
  const fitX: number[][] = [];
  const fitY: number[] = [];
  for (const r of p1) {
    const c: Cell = r.cell;
    const reps = r.result.extra.sweeps["0"] as {
      wallMs: number;
      cpuMs: number;
      counters: Record<string, number>;
    }[];
    const per = (name: string): number => median(reps.map((x) => x.counters[name] ?? 0));
    const varies = COUNTERS.some((n) => new Set(reps.map((x) => x.counters[n] ?? 0)).size > 1);
    const slow = r.load1 > maxLoad;
    const t2 = p2.get(key(c));
    const wallAt = (d: string): string => {
      const sweep = t2?.result.extra.sweeps[d] as { wallMs: number }[] | undefined;
      if (!sweep) return skipped.get(key(c))?.includes(Number(d)) ? "skipped (cost)" : "-";
      return `${span(sweep.map((x) => x.wallMs))}${t2.load1 > maxLoad ? " disc." : ""}`;
    };
    out.push(
      "| " +
        [
          c.group,
          c.mailboxes,
          c.own,
          c.records,
          c.foreignRecords,
          ...COUNTERS.map((n) => f(per(n)) + (varies && n === "metaOps" ? "*" : "")),
          slow ? "disc." : span(reps.map((x) => x.cpuMs)),
          slow ? "disc." : span(reps.map((x) => x.wallMs)),
          wallAt("0.2"),
          wallAt("1"),
          f(r.load1),
          r.node,
        ].join(" | ") +
        " |",
    );
    fitX.push([1, c.mailboxes, c.own, c.own * c.records, (c.mailboxes - c.own) * c.foreignRecords]);
    fitY.push(per("metaOps"));
  }
  if (errors.length > 0)
    out.push(
      `\nErrors: ${errors.map((e) => `${key(e.cell)}: ${String(e.error).slice(0, 120)}`).join("; ")}`,
    );
  if (p1.length >= 6) {
    const [c0, perM, perO, perOR, perFR] = fit(fitX, fitY);
    const pred = fitX.map((x) =>
      x.reduce((s, v, i) => s + v * [c0!, perM!, perO!, perOR!, perFR!][i]!, 0),
    );
    const mean = fitY.reduce((s, v) => s + v, 0) / fitY.length;
    const r2 =
      1 -
      fitY.reduce((s, v, i) => s + (v - pred[i]!) ** 2, 0) /
        fitY.reduce((s, v) => s + (v - mean) ** 2, 0);
    out.push(
      `\nFit of metaOps = c + a*M + b*O + d*O*R + e*(M-O)*foreignR: c=${f(c0!)}, a=${f(perM!)} per mailbox, b=${f(perO!)} per own mailbox, d=${f(perOR!)} per own retained record, e=${f(perFR!)} per foreign retained record; R2=${r2.toFixed(4)}.`,
    );
  }
  out.push("");
}

// Delay model check: wall(d) against cpu + metaOps * d.
out.push(
  "## Delay model check\n\nWall time at a delay against the prediction wall(0) + metaOps x delay (ratio measured / predicted; 1.0 means the walk's call count explains the slowdown). Only cells whose delay-0 and delay sweeps were both taken at load <= ${maxLoad}.\n".replace(
    "${maxLoad}",
    String(maxLoad),
  ),
);
out.push(
  "| pass | cell | delay ms | metaOps | measured wall | predicted | ratio | effective delay per call ms |\n| --- | --- | --- | --- | --- | --- | --- | --- |",
);
for (const r of rows.filter((r) => r.phase === 2 && r.result?.extra)) {
  const base = rows.find(
    (b) => b.phase === 1 && b.pass === r.pass && key(b.cell) === key(r.cell) && b.result?.counters,
  );
  if (!base || base.load1 > maxLoad || r.load1 > maxLoad) continue;
  const w0 = median((base.result.extra.sweeps["0"] as { wallMs: number }[]).map((x) => x.wallMs));
  const ops = median(
    (
      r.result.extra.sweeps[Object.keys(r.result.extra.sweeps)[0]!] as {
        counters: Record<string, number>;
      }[]
    ).map((x) => x.counters.metaOps ?? 0),
  );
  for (const [d, reps] of Object.entries(
    r.result.extra.sweeps as Record<string, { wallMs: number }[]>,
  )) {
    const w = median(reps.map((x) => x.wallMs));
    const predicted = w0 + ops * Number(d);
    out.push(
      `| ${r.pass} | ${key(r.cell)} | ${d} | ${f(ops)} | ${f(w)} | ${f(predicted)} | ${(w / predicted).toFixed(2)} | ${((w - w0) / ops).toFixed(2)} |`,
    );
  }
}
console.log(out.join("\n"));
