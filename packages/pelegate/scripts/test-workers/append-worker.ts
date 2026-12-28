// Child-process helper (kept outside test/ so node --test does not run it as a test) for the concurrency test: appends `count` requests to one mailbox through
// its own FileMailboxStore and prints the assigned sequence numbers as JSON. Arguments:
// <mailboxRoot> <peersRoot> <locksDir> <label> <tag> <count>.

// pelegate-real-time: a separate writer process needs a working clock; its only real wait is the sequence lock, bounded by lock.assignmentWaitMs (30 s), longer than the test timeout
import { createNodeClock } from "../../src/adapters/node-clock.ts";
import { KINDS } from "../../src/kinds/registry.ts";
import { DEFAULTS } from "../../src/settings/schema.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { request } from "../../test/support/store-fixtures.ts";

const [mailboxRoot, peersRoot, locksDir, label, tag, count] = process.argv.slice(2) as [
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
const seqs: number[] = [];
for (let i = 1; i <= Number(count); i++) {
  // Ids are unique per worker: the tag is the first uuid group.
  const id = `${tag.padStart(8, "0")}-0000-4000-8000-${String(i).padStart(12, "0")}`;
  seqs.push((await store.append(mailbox, "request", { ...request(i), id })).seq);
}
process.stdout.write(JSON.stringify(seqs));
