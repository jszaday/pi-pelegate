// Child process of journal-migration.test.ts: runs migrate or bump against a real lock and file
// system. With `blockAt` it announces "reached N" on stdout at that step's hook and then blocks, so
// the parent can SIGKILL it at a known point. With `retryMs` it retries a busy claim until done.
import { existsSync, writeFileSync, writeSync } from "node:fs";
import { nodeJournalFs } from "../journal/fs.ts";
import { bump, migrate, type BumpResult, type MigrationResult } from "../journal/migration.ts";
import { createMigrationLock } from "./journal-lock.ts";

type Args = {
  mode: "migrate" | "bump";
  journalDir: string;
  locksDir: string;
  hostId: string;
  runId: string;
  ticketWaitMs: number;
  blockAt?: number;
  expectedEpoch?: string;
  retryMs?: number;
  /** With `gate`: write `ready`, then wait until `gate` exists before starting (a synchronised race). */
  ready?: string;
  gate?: string;
};

const ARGS_INDEX = 2; // pelegate-protocol: argv[2] is the first argument after node and the script path
const args = JSON.parse(process.argv[ARGS_INDEX]!) as Args;
const stdoutFd = 1; // pelegate-protocol: POSIX standard output, written synchronously so the line is out before a kill
const sleeper = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

function sleep(ms: number | undefined): void {
  // pelegate-real-time: a child process blocks on real time while the parent holds the gate or kills it at a step; the parent bounds every wait
  Atomics.wait(sleeper, 0, 0, ms);
}

if (args.ready !== undefined && args.gate !== undefined) {
  writeFileSync(args.ready, "");
  while (!existsSync(args.gate)) sleep(1);
}

const common = {
  journalDir: args.journalDir,
  hostId: args.hostId,
  fs: nodeJournalFs,
  lock: createMigrationLock({
    locksDir: args.locksDir,
    hostId: args.hostId,
    ticketWaitMs: args.ticketWaitMs,
  }),
  beforeStep: (n: number) => {
    if (n !== args.blockAt) return;
    writeSync(stdoutFd, `reached ${n}\n`);
    sleep(undefined); // blocks until the parent kills this process
  },
};

let result: MigrationResult | BumpResult;
for (;;) {
  const runId = crypto.randomUUID();
  result =
    args.mode === "migrate"
      ? migrate({ ...common, runId })
      : bump({ ...common, runId, expectedEpoch: args.expectedEpoch! });
  if (result.status !== "busy" || args.retryMs === undefined) break;
  sleep(args.retryMs);
}
writeSync(stdoutFd, `result ${JSON.stringify(result)}\n`);
