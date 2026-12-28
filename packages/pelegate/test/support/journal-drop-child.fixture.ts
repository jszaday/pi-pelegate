// A writer process of this branch for journal-owner-drops.test.ts and journal-owner-processes.test.ts (#271, #320): its store announces
// into the journal on the real clock and the default drain scheduler, writes the state of new
// mailboxes in the owner's scope, drops notices one of three ways and ends. Usage:
// node journal-drop-child.fixture.ts <dataRoot> <scopeId> <ownerSessionId> <hostId> <mode>, where mode is
//   overflow-close  a burst larger than journal.queueMaxNotices in one turn, then close() at once;
//   failing-close   appends fail (ENOSPC) so the journal is failing and drops, then close() at once;
//   kill            a burst the queue holds, then SIGKILL before the drain: nothing is recorded.
// After its first write has opened its series it prints `ready` and waits for a line on stdin,
// so the owner can see the series before the burst. It prints one JSON line before it ends: the mailbox names it wrote (32-hex) and the notifier stats.
// Its host identifier is the caller's: on the owner's host a killed child is proven dead by its
// series lock (#291), on another it cannot be (#315).
import { writeSync } from "node:fs";
import { basename, join } from "node:path";
import { KINDS } from "../../src/kinds/registry.ts";
import { createJournalNotifier } from "../../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { errno, faultyFs } from "./journal-notices.ts";
import { agentState, settingsWith } from "./store-fixtures.ts";

const [dataRoot, scopeId, ownerSessionId, hostId, mode] = process.argv.slice(2);
if (
  !dataRoot ||
  !scopeId ||
  !ownerSessionId ||
  !hostId ||
  !["overflow-close", "failing-close", "kill"].includes(mode ?? "")
) {
  throw new Error(
    "usage: <dataRoot> <scopeId> <ownerSessionId> <hostId> overflow-close|failing-close|kill",
  );
}
const QUEUE_MAX = 16; // the schema's minimum, so a burst overflows it cheaply
const BURST = mode === "overflow-close" ? QUEUE_MAX + 24 : 5;
const settings = settingsWith({ journal: { queueMaxNotices: QUEUE_MAX } });
const clock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, ms: number) => {
    // pelegate-real-time: the child process's real Clock; the parent waits for the child's output and then moves its own clock on by the real time that took (journal-owner-drops.ts), so a stall delays it without changing it
    const h = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(h) };
  },
  setInterval: (fn: () => void, ms: number) => {
    // pelegate-real-time: the child process's real Clock; the parent waits for the child's output and then moves its own clock on by the real time that took (journal-owner-drops.ts), so a stall delays it without changing it
    const h = setInterval(fn, ms);
    h.unref();
    return { cancel: () => clearInterval(h) };
  },
  // pelegate-real-time: the child process's real Clock; the parent waits for the child's output and then moves its own clock on by the real time that took (journal-owner-drops.ts), so a stall delays it without changing it
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};
const fs = faultyFs();
const notifier = createJournalNotifier({
  dataRoot,
  settings: () => settings,
  clock,
  host: () => ({ ok: true, hostId, hostname: hostId }),
  runId: () => crypto.randomUUID(),
  pid: process.pid,
  version: "test",
  fs,
});
const store = new FileMailboxStore({
  mailboxRoot: join(dataRoot, "mailboxes"),
  peersRoot: join(dataRoot, "peers"),
  locksDir: join(dataRoot, "locks"),
  kinds: KINDS,
  settings: () => settings,
  clock,
  notices: notifier,
});

const written: string[] = [];
const write = (label: string) => {
  const box = store.locate(scopeId, label);
  store.writeState(box, agentState({ label, scopeId, ownerSessionId, lifecycle: "exited" }));
  written.push(basename(box));
};
const report = () =>
  writeSync(1, `${JSON.stringify({ mailboxes: written, stats: notifier.stats() })}\n`);

// The first write opens the series on the drain of a later turn, so the owner sees a healthy writer.
write("first");
await new Promise((r) => setImmediate(r));
writeSync(1, "ready\n");
await new Promise((r) => process.stdin.once("data", r));
process.stdin.pause();
if (mode === "failing-close") fs.fail("write", errno("ENOSPC"));
for (let i = 0; i < BURST; i++) write(`burst-${i}`);
if (mode === "kill") {
  report();
  process.kill(process.pid, "SIGKILL");
}
notifier.close();
report();
