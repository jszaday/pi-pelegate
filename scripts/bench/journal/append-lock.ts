// Probe 3 (issue #243): a lock file carrying a run id around each append. Costs, behaviour under contention
// with a non-atomic append, a holder killed mid-append, and a holder stalled past the lease.
//   node append-lock.ts [WORKDIR]
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import {
  frame,
  fmt,
  header,
  hr,
  idOf,
  Io,
  payloadFor,
  readFull,
  REPS,
  scan,
  sleepMs,
  spread,
  workDir,
} from "./lib.ts";

const LEASE_MS = 300;
const RETRY_MS = 1;
const COST_APPENDS = 2000;
const COST_APPENDS_DELAYED = 150;
const CONTEND_PROCS = 8;
const CONTEND_RECORDS = 300;
const KILL_WAITERS = 4;
const WAITER_RECORDS = 50;
const STALL_RECORDS = 20;

/** Observer-side lease: the holder's run id must stay unchanged for LEASE_MS of the waiter's own clock. */
class FileLock {
  private seen: { run: string; since: number } | undefined;
  steals = 0;
  waitedMs = 0;
  private io: Io;
  private path: string;
  private run: string;
  constructor(io: Io, path: string, run: string) {
    this.io = io;
    this.path = path;
    this.run = run;
  }
  private readRun(): string | undefined {
    try {
      const fd = this.io.openSync(this.path, "r");
      const text = readFull(this.io, fd, 0, 256).toString();
      this.io.closeSync(fd);
      return (JSON.parse(text) as { run: string }).run;
    } catch {
      return undefined;
    }
  }
  acquire(): void {
    const t0 = hr();
    for (;;) {
      try {
        const fd = this.io.openSync(this.path, "wx");
        const body = Buffer.from(JSON.stringify({ run: this.run, pid: process.pid }));
        this.io.writeSync(fd, body, 0, body.length, null);
        this.io.closeSync(fd);
        this.waitedMs += hr() - t0;
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const holder = this.readRun();
      const now = hr();
      if (holder === undefined) continue;
      if (this.seen === undefined || this.seen.run !== holder)
        this.seen = { run: holder, since: now };
      else if (now - this.seen.since > LEASE_MS) {
        // Steal: rename moves the stale lock away; only one renamer can succeed.
        try {
          this.io.renameSync(this.path, `${this.path}.stale.${this.run}`);
          this.io.unlinkSync(`${this.path}.stale.${this.run}`);
          this.steals++;
        } catch {
          // someone else stole or released first
        }
        this.seen = undefined;
        continue;
      }
      sleepMs(RETRY_MS);
    }
  }
  release(): void {
    if (this.readRun() === this.run) this.io.unlinkSync(this.path);
  }
}

/** mkdir lock: the directory cannot carry the run id, so an owner file goes inside (the extra calls are the cost). */
class DirLock {
  private io: Io;
  private path: string;
  private run: string;
  constructor(io: Io, path: string, run: string) {
    this.io = io;
    this.path = path;
    this.run = run;
  }
  acquire(): void {
    for (;;) {
      try {
        this.io.mkdirSync(this.path);
        const fd = this.io.openSync(join(this.path, "owner"), "w");
        const owner = Buffer.from(this.run);
        this.io.writeSync(fd, owner, 0, owner.length, null);
        this.io.closeSync(fd);
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        sleepMs(RETRY_MS);
      }
    }
  }
  release(): void {
    this.io.unlinkSync(join(this.path, "owner"));
    this.io.rmdirSync(this.path);
  }
}

function appendRecord(io: Io, fd: number, buf: Buffer, nonAtomic: boolean): void {
  if (nonAtomic) {
    const size = io.fstatSync(fd).size;
    io.writeSync(fd, buf, 0, buf.length, size);
  } else io.writeSync(fd, buf, 0, buf.length, null);
}

// ---- child roles ----
const role = process.argv[2];
if (role === "--appender") {
  const [, , , path, lockPath, writerArg, countArg, leaseMode, writeMode] = process.argv;
  const writer = Number(writerArg);
  const io = new Io();
  const fd = fs.openSync(path!, writeMode === "nonatomic" ? "r+" : "a");
  const lock = leaseMode === "none" ? undefined : new FileLock(io, lockPath!, `run-${writer}`);
  const t0 = Date.now();
  let firstOk = 0;
  for (let s = 0; s < Number(countArg); s++) {
    lock?.acquire();
    appendRecord(io, fd, frame(payloadFor(writer, s)), writeMode === "nonatomic");
    if (firstOk === 0) firstOk = Date.now();
    lock?.release();
  }
  console.log(
    JSON.stringify({
      writer,
      startedAt: t0,
      firstOk,
      steals: lock?.steals ?? 0,
      waitedMs: lock?.waitedMs ?? 0,
    }),
  );
  process.exit(0);
}
if (role === "--holder") {
  // holder-torn: take the lock, write a partial record, signal ready, hang. holder-stalled: take the lock,
  // read the size, signal ready, wait for the resume file, then write one whole record at the stale position.
  const [, , , path, lockPath, kind, readyFile, resumeFile, writeMode] = process.argv;
  const io = new Io();
  const lock = new FileLock(io, lockPath!, "run-holder");
  const fd = fs.openSync(path!, writeMode === "nonatomic" ? "r+" : "a");
  lock.acquire();
  const rec = frame(payloadFor(90, 0));
  if (kind === "torn") {
    fs.writeSync(fd, rec, 0, 20);
    fs.writeFileSync(readyFile!, "ready");
    for (;;) sleepMs(1000);
  }
  const size = fs.fstatSync(fd).size;
  fs.writeFileSync(readyFile!, "ready");
  while (!fs.existsSync(resumeFile!)) sleepMs(2);
  if (writeMode === "nonatomic") fs.writeSync(fd, rec, 0, rec.length, size);
  else fs.writeSync(fd, rec, 0, rec.length);
  console.log("holder wrote");
  process.exit(0);
}

const work = workDir(process.argv[2]);
const self = new URL(import.meta.url).pathname;
const journal = join(work, "journal.log");
const lockPath = join(work, "journal.lock");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const reset = (): void => {
  fs.rmSync(lockPath, { force: true });
  fs.rmSync(lockPath + "d", { recursive: true, force: true });
  fs.writeFileSync(journal, "");
};
function exited(child: ChildProcess): Promise<string> {
  let out = "";
  child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr?.on("data", (d: Buffer) => process.stderr.write(d));
  return new Promise((resolve) => child.on("exit", () => resolve(out)));
}
function check(expected: Set<string>): {
  lost: number;
  resyncs: number;
  skipped: number;
  corrupt: number;
} {
  const io = new Io();
  const fd = fs.openSync(journal, "r");
  const s = scan(readFull(io, fd, 0, fs.fstatSync(fd).size));
  fs.closeSync(fd);
  const seen = new Set(s.records.map(idOf));
  const corrupt = s.records.filter(
    (p) => !payloadFor(p.readUInt32LE(0), p.readUInt32LE(4)).equals(p),
  ).length;
  let lost = 0;
  for (const id of expected) if (!seen.has(id)) lost++;
  return { lost, resyncs: s.resyncs, skipped: s.skipped, corrupt };
}

header("Probe 3: append lock");

console.log(
  "\n### A. Cost per append, one writer, no contention (microseconds, median (min..max) of 5 reps)",
);
console.log("| variant | delay ms | us/append | calls/append |");
console.log("|---|---|---|---|");
for (const delay of [0, 0.2, 1]) {
  for (const kind of ["plain", "file", "dir"]) {
    const reps: number[] = [];
    let calls = "";
    const n = delay === 0 ? COST_APPENDS : COST_APPENDS_DELAYED;
    for (let r = 0; r < REPS; r++) {
      reset();
      const io = new Io();
      const fl = new FileLock(io, lockPath, "run-cost");
      const dl = new DirLock(io, lockPath + "d", "run-cost");
      const fd = fs.openSync(journal, "a");
      const buf = frame(payloadFor(1, 1));
      io.delayMs = delay;
      const t0 = hr();
      for (let i = 0; i < n; i++) {
        if (kind === "file") fl.acquire();
        if (kind === "dir") dl.acquire();
        appendRecord(io, fd, buf, false);
        if (kind === "file") fl.release();
        if (kind === "dir") dl.release();
      }
      reps.push(((hr() - t0) / n) * 1000);
      calls = Object.entries(io.resetCounts())
        .map(([k, v]) => `${k}=${v / n}`)
        .join(" ");
      fs.closeSync(fd);
    }
    const name = {
      plain: "plain O_APPEND",
      file: "file lock + O_APPEND",
      dir: "mkdir lock + owner file + O_APPEND",
    }[kind];
    console.log(`| ${name} | ${delay} | ${fmt(spread(reps), 0)} | ${calls} |`);
  }
}

console.log(
  `\n### B. ${CONTEND_PROCS} writers x ${CONTEND_RECORDS} records, all appends under the lock`,
);
console.log(
  "| write mode | lock | lost (total of 5 reps) | corrupt | resyncs | steals | mean wait ms per append |",
);
console.log("|---|---|---|---|---|---|---|");
for (const [writeMode, leaseMode] of [
  ["nonatomic", "lock"],
  ["nonatomic", "none"],
  ["append", "lock"],
] as const) {
  let lost = 0;
  let corrupt = 0;
  let resyncs = 0;
  let steals = 0;
  const waits: number[] = [];
  for (let r = 0; r < REPS; r++) {
    reset();
    const kids = [];
    for (let w = 0; w < CONTEND_PROCS; w++)
      kids.push(
        exited(
          spawn(process.execPath, [
            self,
            "--appender",
            journal,
            lockPath,
            String(w),
            String(CONTEND_RECORDS),
            leaseMode,
            writeMode,
          ]),
        ),
      );
    const outs = await Promise.all(kids);
    const exp = new Set<string>();
    for (let w = 0; w < CONTEND_PROCS; w++)
      for (let s = 0; s < CONTEND_RECORDS; s++) exp.add(`${w}:${s}`);
    const c = check(exp);
    lost += c.lost;
    corrupt += c.corrupt;
    resyncs += c.resyncs;
    for (const o of outs) {
      const j = JSON.parse(o) as { steals: number; waitedMs: number };
      steals += j.steals;
      waits.push(j.waitedMs / CONTEND_RECORDS);
    }
  }
  console.log(
    `| ${writeMode} | ${leaseMode} | ${lost} of ${REPS * CONTEND_PROCS * CONTEND_RECORDS} | ${corrupt} | ${resyncs} | ${steals} | ${fmt(spread(waits), 2)} |`,
  );
}

console.log(
  `\n### C. Holder killed mid-append (lease ${LEASE_MS} ms, ${KILL_WAITERS} waiters x ${WAITER_RECORDS} records)`,
);
console.log(
  "| rep | recovery ms after kill | lost waiter records | resyncs | torn bytes skipped | lock left behind |",
);
console.log("|---|---|---|---|---|---|");
const recoveries: number[] = [];
for (let r = 0; r < REPS; r++) {
  reset();
  const ready = join(work, "ready");
  fs.rmSync(ready, { force: true });
  const holder = spawn(process.execPath, [
    self,
    "--holder",
    journal,
    lockPath,
    "torn",
    ready,
    "-",
    "append",
  ]);
  while (!fs.existsSync(ready)) await sleep(2);
  const tKill = Date.now();
  holder.kill("SIGKILL");
  const kids = [];
  for (let w = 0; w < KILL_WAITERS; w++)
    kids.push(
      exited(
        spawn(process.execPath, [
          self,
          "--appender",
          journal,
          lockPath,
          String(w),
          String(WAITER_RECORDS),
          "lock",
          "append",
        ]),
      ),
    );
  const outs = await Promise.all(kids);
  const first = Math.min(...outs.map((o) => (JSON.parse(o) as { firstOk: number }).firstOk));
  recoveries.push(first - tKill);
  const exp = new Set<string>();
  for (let w = 0; w < KILL_WAITERS; w++)
    for (let s = 0; s < WAITER_RECORDS; s++) exp.add(`${w}:${s}`);
  const c = check(exp);
  console.log(
    `| ${r + 1} | ${first - tKill} | ${c.lost} | ${c.resyncs} | ${c.skipped} | ${fs.existsSync(lockPath)} |`,
  );
}
console.log(
  `recovery median (min..max): ${fmt(spread(recoveries), 0)} ms for a lease of ${LEASE_MS} ms`,
);

console.log(
  `\n### D. Holder stalled past the lease, then writes (waiter writes ${STALL_RECORDS} records after stealing)`,
);
console.log("| write mode | lost accepted records per rep (5 reps) | corrupt | resyncs |");
console.log("|---|---|---|---|");
for (const writeMode of ["nonatomic", "append"]) {
  const losts: number[] = [];
  let corrupt = 0;
  let resyncs = 0;
  for (let r = 0; r < REPS; r++) {
    reset();
    const ready = join(work, "ready");
    const resume = join(work, "resume");
    fs.rmSync(ready, { force: true });
    fs.rmSync(resume, { force: true });
    const holder = spawn(process.execPath, [
      self,
      "--holder",
      journal,
      lockPath,
      "stalled",
      ready,
      resume,
      writeMode,
    ]);
    const holderDone = exited(holder);
    while (!fs.existsSync(ready)) await sleep(2);
    const out = await exited(
      spawn(process.execPath, [
        self,
        "--appender",
        journal,
        lockPath,
        "91",
        String(STALL_RECORDS),
        "lock",
        writeMode,
      ]),
    );
    void out;
    fs.writeFileSync(resume, "go");
    await holderDone;
    const exp = new Set<string>(["90:0"]);
    for (let s = 0; s < STALL_RECORDS; s++) exp.add(`91:${s}`);
    const c = check(exp);
    losts.push(c.lost);
    corrupt += c.corrupt;
    resyncs += c.resyncs;
  }
  console.log(`| ${writeMode} | ${losts.join(", ")} | ${corrupt} | ${resyncs} |`);
}
header("done");
