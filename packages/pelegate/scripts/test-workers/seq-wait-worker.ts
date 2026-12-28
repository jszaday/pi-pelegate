// Child-process helper for the sequence-lock fairness test: waits for a gate file, then appends `count` requests to one mailbox
// back to back and prints, per append, when it started and finished (epoch ms) and the sequence number it got. Arguments:
// <mailboxRoot> <peersRoot> <locksDir> <label> <tag> <count> <gateFile>.

import { existsSync } from "node:fs";
// pelegate-real-time: a separate writer process needs a working clock; its only real wait is the sequence lock, bounded by lock.assignmentWaitMs (30 s), longer than the test timeout
import { createNodeClock } from "../../src/adapters/node-clock.ts";
import { KINDS } from "../../src/kinds/registry.ts";
import { DEFAULTS } from "../../src/settings/schema.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { request } from "../../test/support/store-fixtures.ts";

const [mailboxRoot, peersRoot, locksDir, label, tag, count, gate] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];
const store = new FileMailboxStore({
  mailboxRoot,
  peersRoot,
  locksDir,
  kinds: KINDS,
  settings: () => DEFAULTS,
  clock: createNodeClock(),
});
const mailbox = store.locate("scope-session", label);
const pause = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
// pelegate-real-time: polls for the gate file with no deadline; a stall only delays this worker's start
while (!existsSync(gate)) Atomics.wait(pause, 0, 0, 1);
// pelegate-real-time: stamps each append in the printed result; no test compares the stamps, only the sequence numbers
const epoch = () => performance.timeOrigin + performance.now();
const ops: { start: number; end: number; seq: number }[] = [];
for (let i = 1; i <= Number(count); i++) {
  const id = `${tag.padStart(8, "0")}-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const start = epoch();
  const { seq } = await store.append(mailbox, "request", { ...request(i), id });
  ops.push({ start, end: epoch(), seq });
}
process.stdout.write(JSON.stringify(ops));
