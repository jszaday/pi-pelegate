// Child process for the concurrent peer-sender test. argv[2] is a JSON job
// { dir, inbox, from, count, sender, to, gate, ready, parent }: append `count` peer messages to `inbox`, numbered from
// `from`, once `gate` exists, after writing `ready`. Prints one JSON line {outcome, detail?}.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KINDS } from "../../../src/kinds/registry.ts";
import { FileMailboxStore } from "../../../src/store/mailbox.ts";
import { FakeClock } from "../../support/fake-clock.ts";
import { settingsWith } from "../../support/store-fixtures.ts";
import { peerRecord } from "./peer-world.ts";

interface Job {
  dir: string;
  inbox: string;
  from: number;
  count: number;
  sender: string;
  to: string;
  gate: string;
  ready: string;
  parent: number;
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

const settings = settingsWith();
const store = new FileMailboxStore({
  mailboxRoot: join(job.dir, "mailboxes"),
  peersRoot: join(job.dir, "peers"),
  locksDir: join(job.dir, "locks"),
  kinds: KINDS,
  settings: () => settings,
  clock: new FakeClock(1700000000000),
});
try {
  for (let i = 0; i < job.count; i++)
    await store.append(job.inbox, "peerMessage", peerRecord(job.from + i, job.sender, job.to));
  process.stdout.write(`${JSON.stringify({ outcome: "appended" })}\n`);
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ outcome: "error", detail: error instanceof Error ? error.message : String(error) })}\n`,
  );
}
process.exit(0);
