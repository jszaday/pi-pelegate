// Probe 2 (issue #243): concurrent appenders of framed records and a resynchronising reader.
//   node appenders.ts [WORKDIR] [mode,mode,...]   modes: append nonatomic nonatomic-d0.2 nonatomic-paced short-retry short-abandon
// Each writer process appends records whose payload is derived from (writer, seq), so the reader can tell a
// valid record from a corrupt one by regenerating it. Children are started behind a barrier file.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import {
  frame,
  fmt,
  header,
  idOf,
  load,
  payloadFor,
  readFull,
  REPS,
  scan,
  sleepMs,
  spread,
  workDir,
  Io,
} from "./lib.ts";

const MODES = [
  "append",
  "nonatomic",
  "nonatomic-d0.2",
  "nonatomic-paced",
  "short-retry",
  "short-abandon",
];
const PROCS = [2, 8, 32];
const TOTAL_RECORDS = 9600;
/** Share of records cut short in the short-write modes. */
const SHORT_RATE = 0.1;
const PACE_MAX_MS = 2;

if (process.argv[2] === "--child") {
  const [, , , mode, path, goFile, writerArg, countArg] = process.argv;
  const writer = Number(writerArg);
  const count = Number(countArg);
  const flags = mode!.startsWith("nonatomic") ? "r+" : "a";
  const fd = fs.openSync(path!, flags);
  const gapMs = mode === "nonatomic-d0.2" ? 0.2 : 0;
  let rnd = (writer + 1) * 2654435761;
  const next = (): number => {
    rnd = (Math.imul(rnd, 1664525) + 1013904223) >>> 0;
    return rnd / 2 ** 32;
  };
  while (!fs.existsSync(goFile!)) sleepMs(1);
  const notAccepted: number[] = [];
  for (let seq = 0; seq < count; seq++) {
    const buf = frame(payloadFor(writer, seq));
    if (mode!.startsWith("nonatomic")) {
      const size = fs.fstatSync(fd).size;
      sleepMs(gapMs);
      fs.writeSync(fd, buf, 0, buf.length, size);
      if (mode === "nonatomic-paced") sleepMs(next() * PACE_MAX_MS);
    } else if (mode === "short-retry" && next() < SHORT_RATE) {
      const cut = 1 + Math.floor(next() * (buf.length - 1));
      fs.writeSync(fd, buf, 0, cut);
      sleepMs(0.05);
      fs.writeSync(fd, buf, cut, buf.length - cut);
    } else if (mode === "short-abandon" && next() < SHORT_RATE) {
      const cut = 1 + Math.floor(next() * (buf.length - 1));
      fs.writeSync(fd, buf, 0, cut);
      notAccepted.push(seq);
    } else {
      fs.writeSync(fd, buf, 0, buf.length);
    }
  }
  console.log(JSON.stringify({ writer, count, notAccepted }));
  process.exit(0);
}

const work = workDir(process.argv[2]);
const modes = process.argv[3] === undefined ? MODES : process.argv[3].split(",");
const self = new URL(import.meta.url).pathname;

function runChildren(mode: string, procs: number, path: string): Promise<Set<string>> {
  const goFile = path + ".go";
  fs.rmSync(goFile, { force: true });
  const count = Math.floor(TOTAL_RECORDS / procs);
  const accepted = new Set<string>();
  const waits: Promise<void>[] = [];
  for (let w = 0; w < procs; w++) {
    const child = spawn(process.execPath, [
      self,
      "--child",
      mode,
      path,
      goFile,
      String(w),
      String(count),
    ]);
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => process.stderr.write(d));
    waits.push(
      new Promise((resolve, reject) => {
        child.on("exit", (code) => {
          if (code !== 0) return reject(new Error(`child ${w} exited ${code}`));
          const res = JSON.parse(out) as { notAccepted: number[] };
          const skip = new Set(res.notAccepted);
          for (let s = 0; s < count; s++) if (!skip.has(s)) accepted.add(`${w}:${s}`);
          resolve();
        });
      }),
    );
  }
  fs.writeFileSync(goFile, "go");
  return Promise.all(waits).then(() => accepted);
}

interface Outcome {
  accepted: number;
  yielded: number;
  corrupt: number;
  lost: number;
  duplicates: number;
  skipped: number;
  resyncs: number;
  chunkedMismatch: number;
  stuckTail: number;
}

function verify(path: string, accepted: Set<string>): Outcome {
  const io = new Io();
  const fd = fs.openSync(path, "r");
  const size = fs.fstatSync(fd).size;
  const whole = scan(readFull(io, fd, 0, size));
  const seen = new Set<string>();
  let corrupt = 0;
  let duplicates = 0;
  for (const p of whole.records) {
    const w = p.readUInt32LE(0);
    const s = p.readUInt32LE(4);
    if (!payloadFor(w, s).equals(p)) corrupt++;
    const id = idOf(p);
    if (seen.has(id)) duplicates++;
    seen.add(id);
  }
  let lost = 0;
  for (const id of accepted) if (!seen.has(id)) lost++;
  // Incremental tailing in random window sizes must yield the same records as the whole-file scan.
  let pos = 0;
  let win = 7;
  const chunked = new Set<string>();
  let rnd = 12345;
  while (pos < size) {
    rnd = (Math.imul(rnd, 1664525) + 1013904223) >>> 0;
    win = Math.max(win, 1 + (rnd % 4096));
    const buf = readFull(io, fd, pos, Math.min(win, size - pos));
    const s = scan(buf);
    for (const p of s.records) chunked.add(idOf(p));
    if (s.consumed === 0) {
      if (pos + buf.length >= size) break;
      win *= 2;
      continue;
    }
    pos += s.consumed;
    win = 7;
  }
  let mismatch = 0;
  for (const id of seen) if (!chunked.has(id)) mismatch++;
  for (const id of chunked) if (!seen.has(id)) mismatch++;
  fs.closeSync(fd);
  return {
    accepted: accepted.size,
    yielded: whole.records.length,
    corrupt,
    lost,
    duplicates,
    skipped: whole.skipped,
    resyncs: whole.resyncs,
    chunkedMismatch: mismatch,
    stuckTail: size - whole.consumed,
  };
}

header("Probe 2: concurrent appenders");
console.log(
  "| mode | writers | accepted/run | lost % median (min..max) | corrupt | dup | resyncs median | skipped bytes median | chunked mismatch | stuck tail bytes max | load |",
);
console.log("|---|---|---|---|---|---|---|---|---|---|---|");
for (const mode of modes) {
  for (const procs of PROCS) {
    const rows: Outcome[] = [];
    for (let r = 0; r < REPS; r++) {
      const path = join(work, "journal.log");
      fs.writeFileSync(path, "");
      const accepted = await runChildren(mode, procs, path);
      rows.push(verify(path, accepted));
    }
    const pct = rows.map((o) => (100 * o.lost) / o.accepted);
    console.log(
      `| ${mode} | ${procs} | ${rows[0]!.accepted} | ${fmt(spread(pct), 3)} | ${rows.reduce((a, o) => a + o.corrupt, 0)} | ${rows.reduce((a, o) => a + o.duplicates, 0)} | ${spread(rows.map((o) => o.resyncs)).med} | ${spread(rows.map((o) => o.skipped)).med} | ${rows.reduce((a, o) => a + o.chunkedMismatch, 0)} | ${Math.max(...rows.map((o) => o.stuckTail))} | ${load()} |`,
    );
  }
}
header("done");
