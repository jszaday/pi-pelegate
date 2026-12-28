// Child process for the store race tests. argv[2] is a JSON job:
//   { mode: "lock", path }                        claim a process lock
//   { mode: "claim", dir, mailbox }               FileMailboxStore.claim on a mailbox
// The worker writes `ready` once loaded and starts its job only once `gate` exists, so all workers
// contend at the same moment. It prints one JSON line {outcome, detail?}. A process that won a lock
// or claim keeps it until stdin closes.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KINDS } from "../../../src/kinds/registry.ts";
import { FileMailboxStore } from "../../../src/store/mailbox.ts";
import { claimProcessLock, ProcessLockOccupiedError } from "../../../src/store/lock.ts";
import { FakeClock } from "../../support/fake-clock.ts";
import { settingsWith } from "../../support/store-fixtures.ts";

interface Job {
  mode: "lock" | "claim";
  gate: string;
  ready: string;
  parent: number;
  path?: string;
  dir?: string;
  mailbox?: string;
}

// `node --test` with no file arguments loads this helper directly with no job: do nothing then.
if (process.argv[2] === undefined) process.exit(0);
const job = JSON.parse(process.argv[2]) as Job;
writeFileSync(job.ready, "");
const pause = new Int32Array(new SharedArrayBuffer(4));
// A parent that has ended never opens the gate: stop rather than poll forever. The job carries its pid,
// because one that ended before this line leaves process.ppid already naming the process that adopted us.
while (!existsSync(job.gate)) {
  if (process.ppid !== job.parent) process.exit(1);
  // pelegate-real-time: polls for the gate file with no deadline; a stall only delays this worker's start
  Atomics.wait(pause, 0, 0, 1);
}

function store(dir: string): FileMailboxStore {
  const settings = settingsWith();
  return new FileMailboxStore({
    mailboxRoot: join(dir, "mailboxes"),
    peersRoot: join(dir, "peers"),
    locksDir: join(dir, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock: new FakeClock(1700000000000),
  });
}

function report(outcome: string, detail?: string, hold = false): void {
  process.stdout.write(`${JSON.stringify({ outcome, detail })}\n`);
  if (!hold) process.exit(0);
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
}

try {
  if (job.mode === "lock") {
    claimProcessLock(job.path!);
    report("won", undefined, true);
  } else {
    store(job.dir!).claim(job.mailbox!);
    report("won", undefined, true);
  }
} catch (error) {
  const code = (error as { code?: string }).code;
  if (error instanceof ProcessLockOccupiedError || code === "MAILBOX_CLAIM_OCCUPIED")
    report("occupied", code);
  else {
    const cause = (error as { cause?: { message?: string; code?: string } }).cause;
    report(
      "error",
      `${error instanceof Error ? error.message : String(error)} <- ${cause?.code ?? ""} ${cause?.message ?? ""}`,
    );
  }
}
