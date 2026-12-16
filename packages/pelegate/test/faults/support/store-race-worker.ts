// Child process for the store race tests. argv[2] is a JSON job:
//   { mode: "lock", path }                        claim a process lock
//   { mode: "claim", dir, mailbox }               FileMailboxStore.claim on a mailbox
//   { mode: "append", dir, mailbox, from, count } append `count` requests numbered from `from`
// The job starts only once `gate` exists, so all workers contend at the same moment. It prints one
// JSON line {outcome, detail?}. A process that won a lock or claim keeps it until stdin closes.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { KINDS } from "../../../src/kinds/registry.ts";
import { FileMailboxStore } from "../../../src/store/mailbox.ts";
import { claimProcessLock, ProcessLockOccupiedError } from "../../../src/store/lock.ts";
import { FakeClock } from "../../support/fake-clock.ts";
import { request, settingsWith } from "../../support/store-fixtures.ts";

interface Job {
  mode: "lock" | "claim" | "append";
  gate: string;
  path?: string;
  dir?: string;
  mailbox?: string;
  from?: number;
  count?: number;
}

// `node --test` with no file arguments loads this helper directly with no job: do nothing then.
if (process.argv[2] === undefined) process.exit(0);
const job = JSON.parse(process.argv[2]) as Job;
const pause = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(job.gate)) Atomics.wait(pause, 0, 0, 1);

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
  } else if (job.mode === "claim") {
    store(job.dir!).claim(job.mailbox!);
    report("won", undefined, true);
  } else {
    const s = store(job.dir!);
    for (let i = 0; i < job.count!; i++)
      await s.append(job.mailbox!, "request", request(job.from! + i));
    report("appended");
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
