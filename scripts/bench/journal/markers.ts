// Probe 5 (issue #243): one marker file per scope (a mailbox directory) instead of a journal. Part A: cost of
// checking N markers per pass, with injected per-call delay. Part B: whether an mtime/size marker misses a
// second write inside one timestamp tick, replayed under coarser timestamp granularities, and whether an
// inode change after rename-replace is a usable signal. Usage: node markers.ts [WORKDIR]
import fs from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { fmt, header, hr, Io, readFull, REPS, sleepMs, spread, workDir } from "./lib.ts";

const SCOPES = [64, 256, 1024];
const DELAYS = [0, 0.2, 1];
const PAIRS = 1000;
const GAPS_MS = [0, 0.1, 1, 10, 100];
const GRANULARITIES_NS: [string, bigint][] = [
  ["native", 1n],
  ["1 ms", 1_000_000n],
  ["10 ms", 10_000_000n],
  ["1 s", 1_000_000_000n],
  ["2 s", 2_000_000_000n],
];

const work = workDir(process.argv[2]);
const io = new Io();

header("Probe 5: markers");
console.log(
  "\n### A. Cost of checking markers (milliseconds per pass, median (min..max) of 5 reps)",
);
console.log("| scopes | check | delay ms | ms/pass | calls/pass | load |");
console.log("|---|---|---|---|---|---|");
for (const n of SCOPES) {
  const root = join(work, `scopes-${n}`);
  fs.mkdirSync(root, { recursive: true });
  for (let i = 0; i < n; i++) {
    fs.mkdirSync(join(root, `agent-${i}`));
    fs.writeFileSync(join(root, `agent-${i}`, ".rev"), "00000000");
  }
  fs.writeFileSync(join(root, ".global-rev"), "00000000");
  const checks: Record<string, () => void> = {
    "stat one marker per scope": () => {
      for (let i = 0; i < n; i++) io.statSyncBig(join(root, `agent-${i}`, ".rev"));
    },
    "read one marker per scope (open+read+close)": () => {
      for (let i = 0; i < n; i++) {
        const fd = io.openSync(join(root, `agent-${i}`, ".rev"), "r");
        readFull(io, fd, 0, 8);
        io.closeSync(fd);
      }
    },
    "stat one global marker": () => {
      io.statSyncBig(join(root, ".global-rev"));
    },
  };
  for (const [name, check] of Object.entries(checks)) {
    for (const delay of DELAYS) {
      const passes = delay === 0 ? 10 : 3;
      const reps: number[] = [];
      let calls = "";
      const l0 = loadavg()[0]!;
      for (let r = 0; r < REPS; r++) {
        io.delayMs = delay;
        io.resetCounts();
        let total = 0;
        for (let p = 0; p < passes; p++) {
          const t0 = hr();
          check();
          total += hr() - t0;
        }
        reps.push(total / passes);
        calls = Object.entries(io.resetCounts())
          .map(([k, v]) => `${k}=${v / passes}`)
          .join(" ");
      }
      console.log(
        `| ${n} | ${name} | ${delay} | ${fmt(spread(reps), 2)} | ${calls} | ${l0.toFixed(1)} |`,
      );
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(
  `\n### B1. Native timestamp resolution: consecutive in-place same-size writes (${PAIRS} pairs per gap)`,
);
const markerPath = join(work, "marker");
fs.writeFileSync(markerPath, "00000000");
const fd = fs.openSync(markerPath, "r+");
interface Pair {
  gapMs: number;
  deltaNs: bigint;
  sizeSame: boolean;
}
const pairs: Pair[] = [];
for (const gap of GAPS_MS) {
  for (let i = 0; i < PAIRS; i++) {
    fs.writeSync(fd, String(i * 2).padStart(8, "0"), 0);
    const a = fs.statSync(markerPath, { bigint: true });
    sleepMs(gap);
    fs.writeSync(fd, String(i * 2 + 1).padStart(8, "0"), 0);
    const b = fs.statSync(markerPath, { bigint: true });
    pairs.push({ gapMs: gap, deltaNs: b.mtimeNs - a.mtimeNs, sizeSame: a.size === b.size });
  }
}
console.log(
  "| gap between writes ms | pairs with identical native mtime | median mtime delta ns |",
);
console.log("|---|---|---|");
for (const gap of GAPS_MS) {
  const rows = pairs.filter((p) => p.gapMs === gap);
  const same = rows.filter((p) => p.deltaNs === 0n).length;
  const deltas = rows.map((p) => Number(p.deltaNs));
  console.log(`| ${gap} | ${same} of ${rows.length} | ${spread(deltas).med.toFixed(0)} |`);
}
console.log(
  "\n### B2. Same-size marker replayed under coarser timestamp granularity: pairs where (mtime, size) is unchanged although two writes happened",
);
console.log("| gap between writes ms | " + GRANULARITIES_NS.map(([n]) => n).join(" | ") + " |");
console.log("|---|" + GRANULARITIES_NS.map(() => "---").join("|") + "|");
{
  // Replay needs absolute mtimes: redo the measurement keeping both stats.
  for (const gap of GAPS_MS) {
    const misses = GRANULARITIES_NS.map(() => 0);
    for (let i = 0; i < PAIRS; i++) {
      fs.writeSync(fd, String(i * 2).padStart(8, "0"), 0);
      const a = fs.statSync(markerPath, { bigint: true });
      sleepMs(gap);
      fs.writeSync(fd, String(i * 2 + 1).padStart(8, "0"), 0);
      const b = fs.statSync(markerPath, { bigint: true });
      GRANULARITIES_NS.forEach(([, g], k) => {
        if (a.mtimeNs / g === b.mtimeNs / g && a.size === b.size) misses[k]!++;
      });
    }
    console.log(
      `| ${gap} | ${misses.map((m) => `${((100 * m) / PAIRS).toFixed(1)} %`).join(" | ")} |`,
    );
  }
}
fs.closeSync(fd);

console.log("\n### B3. Rename-replace marker: does the inode change on every replacement?");
{
  const total = 5000;
  let sameAsPrev = 0;
  const seen = new Set<bigint>();
  let reusedEver = 0;
  let prev = 0n;
  for (let i = 0; i < total; i++) {
    const tmp = markerPath + ".tmp";
    fs.writeFileSync(tmp, String(i).padStart(8, "0"));
    fs.renameSync(tmp, markerPath);
    const ino = fs.statSync(markerPath, { bigint: true }).ino;
    if (ino === prev) sameAsPrev++;
    if (seen.has(ino)) reusedEver++;
    seen.add(ino);
    prev = ino;
  }
  console.log(
    `${total} replacements: inode equal to the previous one ${sameAsPrev} times; an inode seen before ${reusedEver} times`,
  );
}
header("done");
