// What dead journal series cost a follower, and what the retention sweep gives back (#256, #283).
//   node scripts/bench/journal-dead-series.ts [--sizes 0,1000,10000] [--reps 7]
// For each size N: a ready journal with 8 live series of this host and N dead ones (cleanly closed
// series of a short-lived process: one header and one notice, no record, untouched for longer than
// journal.segmentRetentionMs). Measured, with the tree's own follower over a counting file-system port:
//   start        a new follower's first poll: the owner's start, which looks up every series' end
//   early poll   an idle poll within journal.registryStaleMs of the start: a series not yet retired
//                costs two stats
//   steady poll  an idle poll once the dead series are retired: the host directory listing only
//   sweep        one pass of store/journal-sweep.ts over the tree (then everything is measured again)
// Calls are deterministic; times are medians of --reps runs on this machine and only illustrate.
//   node scripts/bench/journal-dead-series.ts --foreign 1000,10000 [--delay-ms 0,1]
// Instead: one sweep over N series of another host that are all within
// journal.foreignSeriesRetentionMs (a record and a segment each, refreshed a minute ago), so none may
// go. Measured: the sweep's file calls, its wall time, and the longest stretch in which it held the
// event loop (the largest gap between turns of a timer that asks for one every millisecond). With
// --delay-ms each file call first spins for that long, as on a slow or network file system.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const root = new URL("../../packages/pelegate/", import.meta.url).pathname;
const { createJournalFollower } = await import(`${root}src/store/journal-follower.ts`);
const { nodeJournalFs } = await import(`${root}src/journal/fs.ts`);
const { encodeFrame, encodeHeaderBody, makeHeader, segmentName } = await import(
  `${root}src/journal/format.ts`
);
const { encodeNotice } = await import(`${root}src/journal/notice.ts`);
const { encodeJsonBody } = await import(`${root}src/journal/format.ts`);
const { sweepJournal, nodeSeriesLocks } = await import(`${root}src/store/journal-sweep.ts`);
const { claimProcessLock } = await import(`${root}src/store/lock.ts`);
const { journalSeriesLockPath } = await import(`${root}src/store/journal-lock.ts`);
const { settingsWith } = await import(`${root}test/support/store-fixtures.ts`);

const args = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? fallback : args[i + 1]!;
};
const sizes = flag("sizes", "0,1000,10000").split(",").map(Number);
const foreign = args.includes("--foreign")
  ? flag("foreign", "1000,10000").split(",").map(Number)
  : undefined;
const delays = flag("delay-ms", "0").split(",").map(Number);
const reps = Number(flag("reps", "7"));
const LIVE = 8;
const EPOCH = "0123456789abcdef0123456789abcdef";
const HOST = "bench-host";
const settings = settingsWith({ journal: { mode: "journal" } });
const { frameMaxBytes, registryStaleMs, segmentRetentionMs } = settings.journal;

function writeSeries(dir: string, series: string): void {
  const seriesDir = join(dir, EPOCH, HOST, series);
  mkdirSync(seriesDir, { recursive: true });
  const header = encodeFrame(
    encodeHeaderBody(makeHeader({ epoch: EPOCH, host: HOST, series }, 1)),
    frameMaxBytes,
  );
  const body = encodeFrame(
    encodeJsonBody(encodeNotice({ kind: "state", mailbox: "0".repeat(32), at: 1 })),
    frameMaxBytes,
  );
  writeFileSync(join(seriesDir, segmentName(1)), Buffer.concat([header, body]));
}

function tree(n: number): string {
  const base = mkdtempSync(join(tmpdir(), "pelegate-dead-series-"));
  const dir = join(base, "journal");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "format.json"),
    JSON.stringify({
      major: 1,
      minor: 0,
      state: "ready",
      epoch: EPOCH,
      runId: randomUUID(),
      hostId: HOST,
    }),
  );
  for (let i = 0; i < LIVE; i++) writeSeries(dir, `live-${i}`);
  for (let i = 0; i < n; i++) writeSeries(dir, `dead-${i}`);
  return dir;
}

let calls = 0;
const counting = Object.fromEntries(
  Object.entries(nodeJournalFs).map(([k, f]) => [
    k,
    (...a: unknown[]) => {
      calls += 1;
      return (f as (...x: unknown[]) => unknown)(...a);
    },
  ]),
);

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

function measure(dir: string): Record<string, { calls: number; ms: number }> {
  const out: Record<string, { calls: number[]; ms: number[] }> = {
    start: { calls: [], ms: [] },
    early: { calls: [], ms: [] },
    steady: { calls: [], ms: [] },
  };
  for (let r = 0; r < reps; r++) {
    let now = Date.now();
    const clock = { now: () => now, setTimeout() {}, setInterval() {}, sleep: async () => {} };
    const follower = createJournalFollower({
      journalDir: dir,
      settings: () => settings,
      clock,
      fs: counting,
    });
    const step = (key: string): void => {
      calls = 0;
      const t = performance.now();
      follower.poll();
      out[key]!.ms.push(performance.now() - t);
      out[key]!.calls.push(calls);
    };
    step("start");
    now += 1000;
    step("early");
    now += registryStaleMs + settings.journal.registryRefreshMs;
    follower.poll(); // retires the quiet series (reads the registry once)
    now += 1000;
    step("steady");
    follower.close();
  }
  return Object.fromEntries(
    Object.entries(out).map(([k, v]) => [k, { calls: median(v.calls), ms: median(v.ms) }]),
  );
}

const { nodeSweepFs } = await import(`${root}src/store/journal-sweep.ts`);
const { encodeJsonBody: encodeRecord } = await import(`${root}src/journal/format.ts`);

async function foreignSweep(n: number, delayMs: number): Promise<string> {
  const dir = tree(0);
  const other = "bench-other";
  const at = Date.now() - 60_000;
  for (let i = 0; i < n; i++) {
    const series = `young-${i}`;
    const seriesDir = join(dir, EPOCH, other, series);
    mkdirSync(seriesDir, { recursive: true });
    writeFileSync(join(seriesDir, segmentName(1)), "x");
    mkdirSync(join(dir, "registry", other), { recursive: true });
    writeFileSync(
      join(dir, "registry", other, `${series}.json`),
      encodeRecord({ series, refreshedAt: at, dropped: 0, runId: randomUUID(), pid: 1 }),
    );
  }
  let fsCalls = 0;
  const spin = (): void => {
    const until = performance.now() + delayMs;
    while (performance.now() < until);
  };
  const fs = Object.fromEntries(
    Object.entries(nodeSweepFs).map(([k, f]) => [
      k,
      (...a: unknown[]) => {
        fsCalls += 1;
        if (delayMs > 0) spin();
        return (f as (...x: unknown[]) => unknown)(...a);
      },
    ]),
  );
  let last = performance.now();
  let longest = 0;
  const timer = setInterval(() => {
    const t = performance.now();
    longest = Math.max(longest, t - last);
    last = t;
  }, 1);
  try {
    const t = performance.now();
    last = t;
    const report = await sweepJournal({
      journalDir: dir,
      hostId: HOST,
      settings: () => settings,
      clock: {
        now: () => Date.now(),
        sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
      },
      runId: () => randomUUID(),
      locks: nodeSeriesLocks(join(dir, "..", "locks"), HOST),
      fs,
    });
    const wall = performance.now() - t;
    longest = Math.max(longest, performance.now() - last);
    return `| ${n} | ${delayMs} | ${fsCalls} | ${wall.toFixed(0)} | ${longest.toFixed(1)} | ${report.removedSeries} |`;
  } finally {
    clearInterval(timer);
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}

if (foreign !== undefined) {
  console.log(`Node ${process.version}, foreign series within the window, one sweep each`);
  console.log("| series | delay ms/call | file calls | wall ms | longest hold ms | removed |");
  console.log("| --- | --- | --- | --- | --- | --- |");
  for (const delayMs of delays)
    for (const n of foreign) console.log(await foreignSweep(n, delayMs));
  process.exit(0);
}

const rows: string[] = [];
for (const n of sizes) {
  const dir = tree(n);
  try {
    // The live series' writer is this process: it holds their series locks, so the sweep keeps them.
    const held = Array.from({ length: LIVE }, (_, i) =>
      claimProcessLock(journalSeriesLockPath(join(dir, "..", "locks"), HOST, `live-${i}`), {
        owner: { runId: randomUUID(), hostId: HOST },
      }),
    );
    const before = measure(dir);
    const t = performance.now();
    const report = await sweepJournal({
      journalDir: dir,
      hostId: HOST,
      settings: () => settings,
      clock: { now: () => Date.now() + segmentRetentionMs + 1, sleep: async () => {} },
      runId: () => randomUUID(),
      locks: nodeSeriesLocks(join(dir, "..", "locks"), HOST),
    });
    const sweepMs = performance.now() - t;
    for (const release of held) release();
    const after = measure(dir);
    for (const k of ["start", "early", "steady"] as const)
      rows.push(
        `| ${n} | ${k} | ${before[k]!.calls} | ${before[k]!.ms.toFixed(2)} | ${after[k]!.calls} | ${after[k]!.ms.toFixed(2)} |`,
      );
    rows.push(
      `| ${n} | sweep | removed ${report.removedSeries}, kept live ${report.keptLive} | ${sweepMs.toFixed(1)} | | |`,
    );
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}
console.log(`Node ${process.version}, ${LIVE} live series, reps ${reps}`);
console.log(
  "| dead series | pass | calls before | ms before | calls after sweep | ms after sweep |",
);
console.log("| --- | --- | --- | --- | --- | --- |");
for (const row of rows) console.log(row);
