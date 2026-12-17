// Probe 1 (issue #243): cost of one journal tail pass against one tree walk, with an injected per-call delay
// on metadata calls and counted syscalls. Usage: node tail-vs-walk.ts [WORKDIR]   (WORKDIR must be empty or new; default: a fresh temp directory, removed at exit)
import fs from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import {
  frame,
  fmt,
  header,
  hr,
  Io,
  payloadFor,
  readFull,
  REPS,
  scan,
  sleepMs,
  spread,
  workDir,
} from "./lib.ts";

const work = workDir(process.argv[2]);
const io = new Io();
const DELAYS = [0, 0.2, 1];
const SIZES: [string, number][] = [
  ["1 KB", 1024],
  ["1 MB", 1024 * 1024],
  ["64 MB", 64 * 1024 * 1024],
];
const NEW_ENTRIES = [0, 1, 100];
const WALK_DIRS = [64, 256, 1024];
const FILES_PER_DIR = 10;
const PASSES = 20;
const WALK_PASSES = 3;

header("Probe 1: tail pass vs walk");

// Calibrate the injected delay: what a nominal delay really costs per call.
for (const d of DELAYS) {
  const t0 = hr();
  for (let i = 0; i < 200; i++) sleepMs(d);
  console.log(`calibration: nominal ${d} ms -> ${((hr() - t0) / 200).toFixed(3)} ms per call`);
}

function makeJournal(path: string, bytes: number): number {
  const chunk: Buffer[] = [];
  let n = 0;
  let size = 0;
  while (size < 1024 * 1024 && size < bytes) {
    const f = frame(payloadFor(1, n++));
    chunk.push(f);
    size += f.length;
  }
  const block = Buffer.concat(chunk);
  const fd = fs.openSync(path, "w");
  let written = 0;
  while (written < bytes) {
    fs.writeSync(fd, block);
    written += block.length;
  }
  fs.closeSync(fd);
  return written;
}

type Mode = "held-fd" | "path";
function tailPass(mode: Mode, path: string, fd: number, off: number): number {
  let size: number;
  let useFd = fd;
  if (mode === "held-fd") size = io.fstatSync(fd).size;
  else size = io.statSync(path).size;
  if (size <= off) return off;
  if (mode === "path") useFd = io.openSync(path, "r");
  const buf = readFull(io, useFd, off, size - off);
  if (mode === "path") io.closeSync(useFd);
  return off + scan(buf).consumed;
}

const callsText = (c: Record<string, number>, passes: number): string =>
  Object.entries(c)
    .map(([k, v]) => `${k}=${v / passes}`)
    .join(" ");

console.log("\n### Tail pass (microseconds per pass, median (min..max) of 5 reps; calls per pass)");
console.log("| journal | new entries | mode | delay ms | us/pass | calls/pass | load |");
console.log("|---|---|---|---|---|---|---|");
for (const [label, bytes] of SIZES) {
  const path = join(work, `journal-${bytes}.log`);
  makeJournal(path, bytes);
  for (const entries of NEW_ENTRIES) {
    for (const mode of ["held-fd", "path"] as Mode[]) {
      for (const delay of DELAYS) {
        const reps: number[] = [];
        let calls = "";
        const loadBefore = loadavg()[0]!;
        for (let r = 0; r < REPS; r++) {
          const fd = fs.openSync(path, "r");
          let off = fs.fstatSync(fd).size;
          let total = 0;
          io.resetCounts();
          for (let p = 0; p < PASSES; p++) {
            if (entries > 0) {
              const bufs: Buffer[] = [];
              for (let e = 0; e < entries; e++) bufs.push(frame(payloadFor(2, p * entries + e)));
              fs.appendFileSync(path, Buffer.concat(bufs));
            }
            io.delayMs = delay;
            const t0 = hr();
            off = tailPass(mode, path, fd, off);
            total += hr() - t0;
          }
          reps.push((total / PASSES) * 1000);
          calls = callsText(io.resetCounts(), PASSES);
          fs.closeSync(fd);
        }
        console.log(
          `| ${label} | ${entries} | ${mode} | ${delay} | ${fmt(spread(reps), 0)} | ${calls} | ${loadBefore.toFixed(1)} |`,
        );
      }
    }
  }
  fs.rmSync(path);
}

console.log("\n### Tree walk (milliseconds per pass; files per directory = " + FILES_PER_DIR + ")");
console.log("| dirs | walk | delay ms | ms/pass | calls/pass | load |");
console.log("|---|---|---|---|---|---|");
for (const n of WALK_DIRS) {
  const root = join(work, `tree-${n}`);
  fs.mkdirSync(root, { recursive: true });
  for (let i = 0; i < n; i++) {
    const dir = join(root, `agent-${i}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(join(dir, "state.json"), '{"v":1}');
    for (let f = 1; f < FILES_PER_DIR; f++)
      fs.writeFileSync(join(dir, `rec-${f}.json`), '{"id":1}');
  }
  const walks: Record<string, () => void> = {
    "readdir + readdir/stat every file": () => {
      for (const d of io.readdirSync(root))
        for (const f of io.readdirSync(join(root, d))) io.statSync(join(root, d, f));
    },
    "readdir + stat every dir": () => {
      for (const d of io.readdirSync(root)) io.statSync(join(root, d));
    },
  };
  for (const [name, walk] of Object.entries(walks)) {
    for (const delay of DELAYS) {
      const reps: number[] = [];
      let calls = "";
      const passes = delay === 0 ? 5 : WALK_PASSES;
      const loadBefore = loadavg()[0]!;
      for (let r = 0; r < REPS; r++) {
        io.delayMs = delay;
        io.resetCounts();
        let total = 0;
        for (let p = 0; p < passes; p++) {
          const t0 = hr();
          walk();
          total += hr() - t0;
        }
        reps.push(total / passes);
        calls = callsText(io.resetCounts(), passes);
      }
      console.log(
        `| ${n} | ${name} | ${delay} | ${fmt(spread(reps), 1)} | ${calls} | ${loadBefore.toFixed(1)} |`,
      );
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
}
header("done");
