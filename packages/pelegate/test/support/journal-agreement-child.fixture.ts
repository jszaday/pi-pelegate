// A writer process for journal-shadow-agreement.test.ts: this branch's store with the real journal
// notifier, in shadow mode, on the real file system. argv[2] is a JSON job:
//   { dataRoot, scopeId, segmentMaxBytes?, frameMaxBytes? }
// The host identifier comes from the host-identity adapter, so the parent sets PELEGATE_HOST_ID in
// this process's environment. Commands arrive one JSON object per stdin line, and each gets one
// JSON line on stdout:
//   { cmd: "write", ops, flush }   run `ops` in order (an append and a mark await their locks), then
//                                  flush the notifier when `flush`; reply with the notifier's stats
//   { cmd: "close", ops }          run `ops`, which must all be synchronous ("state"), and close the
//                                  notifier on the same turn, so its queue is still full at close;
//                                  reply with the stats before and after, then exit
//   { cmd: "block", ops }          run synchronous `ops` without yielding, so no drain runs, reply,
//                                  and wait until the parent kills this process (a failsafe exits)
// An op is { op: "state" | "append" | "processed", label, n }.

import fs, { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { resolveHostIdentity } from "../../src/adapters/host-identity.ts";
import { createNodeClock } from "../../src/adapters/node-clock.ts";
import { KINDS } from "../../src/kinds/registry.ts";
import { createJournalNotifier } from "../../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { agentState, request, settingsWith, uuid } from "./store-fixtures.ts";

// `node --test` with no file arguments loads this helper directly with no job: do nothing then.
if (process.argv[2] === undefined) process.exit(0);

interface Job {
  dataRoot: string;
  scopeId: string;
  segmentMaxBytes?: number;
  frameMaxBytes?: number;
}
interface Op {
  op: "state" | "append" | "processed";
  label: string;
  n: number;
}
type Command =
  | { cmd: "write"; ops: Op[]; flush: boolean }
  | { cmd: "close"; ops: Op[] }
  | { cmd: "block"; ops: Op[] };

const job = JSON.parse(process.argv[2]) as Job;
const STDOUT_FD = 1; // written synchronously, so a reply is out before a kill
const FAILSAFE_MS = 60000; // a blocked writer whose parent never kills it must not outlive the run

// As in scripts/test-env.mjs: nothing here depends on durability, and fsync on a loaded disk is slow.
fs.fsyncSync = function fsyncSyncStub() {};
syncBuiltinESMExports();

const settings = settingsWith({
  journal: {
    mode: "shadow",
    ...(job.segmentMaxBytes === undefined ? {} : { segmentMaxBytes: job.segmentMaxBytes }),
    ...(job.frameMaxBytes === undefined ? {} : { frameMaxBytes: job.frameMaxBytes }),
    // Rotation never removes a segment the parent has not read yet: compaction is not under test.
    retainedSegments: 1000,
  } as never,
});
const clock = createNodeClock();
const notifier = createJournalNotifier({
  dataRoot: job.dataRoot,
  settings: () => settings,
  clock,
  host: () => {
    const r = resolveHostIdentity(process.env, hostname(), job.dataRoot);
    return r.ok ? { ok: true, hostId: r.hostId, hostname: hostname() } : r;
  },
  runId: () => crypto.randomUUID(),
  pid: process.pid,
  version: "agreement-test",
});
const store = new FileMailboxStore({
  mailboxRoot: join(job.dataRoot, "mailboxes"),
  peersRoot: join(job.dataRoot, "peers"),
  locksDir: join(job.dataRoot, "locks"),
  kinds: KINDS,
  settings: () => settings,
  clock,
  notices: notifier,
});

function reply(value: Record<string, unknown>): void {
  writeSync(STDOUT_FD, `${JSON.stringify(value)}\n`);
}

function runSync(op: Op): void {
  if (op.op !== "state") throw new Error(`op ${op.op} is not synchronous`);
  const box = store.locate(job.scopeId, op.label);
  store.writeState(box, agentState({ scopeId: job.scopeId, label: op.label, updatedAt: op.n }));
}

async function run(op: Op): Promise<void> {
  const box = store.locate(job.scopeId, op.label);
  if (op.op === "state") runSync(op);
  else if (op.op === "append") await store.append(box, "request", request(op.n));
  else await store.markProcessed(box, "child", uuid(op.n));
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const command = JSON.parse(line) as Command;
  if (command.cmd === "write") {
    for (const op of command.ops) await run(op);
    if (command.flush) notifier.flush();
    reply({ stats: notifier.stats() });
  } else if (command.cmd === "close") {
    for (const op of command.ops) runSync(op);
    const before = notifier.stats();
    notifier.close();
    reply({ before, after: notifier.stats() });
    process.exit(0);
  } else {
    for (const op of command.ops) runSync(op);
    reply({ stats: notifier.stats() });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, FAILSAFE_MS);
    process.exit(3);
  }
}
