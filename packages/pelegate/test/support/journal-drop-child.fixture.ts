// A writer process of this branch for journal-shadow-drops.test.ts (#271): its store announces into
// the journal in shadow mode on the real clock and the default drain scheduler, drops notices one
// of three ways and ends. Usage: node journal-drop-child.fixture.ts <dataRoot> <mode>, where mode is
//   overflow-close  a burst larger than journal.queueMaxNotices in one turn, then close() at once;
//   failing-close   appends fail (ENOSPC) so the journal is failing and drops, then close() at once;
//   kill            a burst the queue holds, then SIGKILL before the drain: nothing is recorded.
// It prints one JSON line before it ends: the mailbox names it wrote (32-hex) and the notifier stats.
import { writeSync } from "node:fs";
import { basename, join } from "node:path";
import { KINDS } from "../../src/kinds/registry.ts";
import { createJournalNotifier } from "../../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { errno, faultyFs } from "./journal-notices.ts";
import { agentState, settingsWith } from "./store-fixtures.ts";

const [dataRoot, mode] = process.argv.slice(2);
if (!dataRoot || !["overflow-close", "failing-close", "kill"].includes(mode ?? "")) {
  throw new Error("usage: <dataRoot> overflow-close|failing-close|kill");
}
const QUEUE_MAX = 16; // the schema's minimum, so a burst overflows it cheaply
const BURST = mode === "overflow-close" ? QUEUE_MAX + 24 : 5;
const settings = settingsWith({ journal: { mode: "shadow", queueMaxNotices: QUEUE_MAX } as never });
const clock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, ms: number) => {
    const h = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(h) };
  },
  setInterval: (fn: () => void, ms: number) => {
    const h = setInterval(fn, ms);
    h.unref();
    return { cancel: () => clearInterval(h) };
  },
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};
const fs = faultyFs();
const notifier = createJournalNotifier({
  dataRoot,
  settings: () => settings,
  clock,
  host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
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
  const box = store.locate("scope-session", label);
  store.writeState(box, agentState({ label }));
  written.push(basename(box));
};
const report = () =>
  writeSync(1, `${JSON.stringify({ mailboxes: written, stats: notifier.stats() })}\n`);

// The first write opens the series on the drain of a later turn, so the owner sees a healthy writer.
write("first");
await new Promise((r) => setImmediate(r));
if (mode === "failing-close") fs.fail("write", errno("ENOSPC"));
for (let i = 0; i < BURST; i++) write(`burst-${i}`);
if (mode === "kill") {
  report();
  process.kill(process.pid, "SIGKILL");
}
notifier.close();
report();
