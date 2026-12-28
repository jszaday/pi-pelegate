// A store process built from the published 0.4.0 package, for the cross-version test
// (journal-cross-version.test.ts). It imports that build by path, so nothing here depends on this
// branch's store. Usage: node journal-v040-child.fixture.ts <tree> <dataRoot> write|read [mailbox]
// where <tree> is the installed @jszaday/pelegate directory. It prints one JSON line.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { agentState, request, uuid } from "./store-fixtures.ts";

const [tree, dataRoot, mode, given] = process.argv.slice(2);
if (!tree || !dataRoot || (mode !== "write" && mode !== "read")) {
  throw new Error(
    "usage: <tree> <dataRoot> write|read [mailbox]; pass the 0.4.0 package directory",
  );
}
const load = (path: string) => import(pathToFileURL(join(tree, "dist", path)).href);
const { FileMailboxStore } = await load("store/mailbox.js");
const { KINDS } = await load("kinds/registry.js");
const { DEFAULTS } = await load("settings/schema.js");

const clock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, ms: number) => {
    // pelegate-real-time: the child process's real Clock; the parent waits for the child's output and compares none of its timestamps, so a stall delays it without changing it
    const h = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(h) };
  },
  setInterval: (fn: () => void, ms: number) => {
    // pelegate-real-time: the child process's real Clock; the parent waits for the child's output and compares none of its timestamps, so a stall delays it without changing it
    const h = setInterval(fn, ms);
    return { cancel: () => clearInterval(h) };
  },
  // pelegate-real-time: the child process's real Clock; the parent waits for the child's output and compares none of its timestamps, so a stall delays it without changing it
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};
const store = new FileMailboxStore({
  mailboxRoot: join(dataRoot, "mailboxes"),
  peersRoot: join(dataRoot, "peers"),
  locksDir: join(dataRoot, "locks"),
  kinds: KINDS,
  settings: () => DEFAULTS,
  clock,
});

if (mode === "write") {
  const box = store.locate("scope-session", "worker");
  const release = store.claim(box);
  release();
  store.writeState(box, agentState());
  await store.append(box, "request", request(1));
  await store.markProcessed(box, "child", uuid(1));
  console.log(JSON.stringify({ mailbox: box, version: "0.4.0" }));
} else {
  const box = given as string;
  const listed = store.list(box, ["request"]).map((r: { record: { id: string } }) => r.record.id);
  const scanned = store.scan("scope-session");
  const sweep = await store.sweepTemporaryFiles(Date.now() + 3_600_000);
  console.log(
    JSON.stringify({
      listed,
      read: store.read(box, "request", uuid(1))?.record.id ?? null,
      state: store.readState(box)?.label ?? null,
      processed: [...store.processedIds(box, "child")],
      scanned: scanned.entries.map((e: { state: { label: string } }) => e.state.label),
      scanIssues: scanned.issues.length,
      sweepIssues: sweep.length,
    }),
  );
}
