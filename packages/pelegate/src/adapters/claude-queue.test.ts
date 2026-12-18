import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { FileQueue, openClaudeQueues, parseInjection, parseSettled } from "./claude-queue.ts";

function dirs(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pelegate-queue-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mailboxRoot = join(root, "mailboxes");
  const mailbox = join(mailboxRoot, "a".repeat(32));
  mkdirSync(mailbox, { recursive: true });
  return { root, mailboxRoot, mailbox };
}

test("entries are listed in write order and removed one by one", (t) => {
  const d = dirs(t);
  const { injections } = openClaudeQueues(d.mailboxRoot, d.mailbox);
  for (const text of ["first", "second", "third"])
    injections.append({ text, mode: "prompt", at: 1 });
  assert.deepEqual(
    injections.list().map((e) => e.value.text),
    ["first", "second", "third"],
  );
  injections.remove(injections.list()[0]!.name);
  assert.deepEqual(
    injections.list().map((e) => e.value.text),
    ["second", "third"],
  );
  // A fourth write after a removal still sorts last.
  injections.append({ text: "fourth", mode: "steer", at: 2 });
  assert.equal(injections.list().at(-1)!.value.text, "fourth");
});

test("a missing queue directory is an empty queue and clear removes everything", (t) => {
  const d = dirs(t);
  const { injections, settled } = openClaudeQueues(d.mailboxRoot, d.mailbox);
  assert.deepEqual(injections.list(), []);
  settled.append({ sessionId: "s", stopHookActive: false, at: 1 });
  settled.clear();
  assert.deepEqual(settled.list(), []);
});

test("files are private and no temp file is left behind", (t) => {
  const d = dirs(t);
  const { injections } = openClaudeQueues(d.mailboxRoot, d.mailbox);
  injections.append({ text: "x", mode: "prompt", at: 1 });
  const names = readdirSync(injections.directory);
  assert.equal(names.length, 1);
  assert.match(names[0]!, /^[0-9]{10}-[0-9a-f-]{36}\.json$/);
});

test("a corrupt entry is set aside with a cause and action, and the rest still read", (t) => {
  const d = dirs(t);
  const warnings: string[] = [];
  const { injections } = openClaudeQueues(d.mailboxRoot, d.mailbox, (m) => warnings.push(m));
  injections.append({ text: "good", mode: "prompt", at: 1 });
  const bad = join(injections.directory, "0000000000-00000000-0000-4000-8000-000000000000.json");
  writeFileSync(bad, "{not json");
  const entries = injections.list();
  assert.deepEqual(
    entries.map((e) => e.value.text),
    ["good"],
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /set aside as .*\.rejected.*Action:/);
  assert.ok(readdirSync(injections.directory).some((n) => n.endsWith(".rejected")));
  assert.equal(injections.list().length, 1, "the rejected file is not read again");
});

test("a well-formed file with the wrong shape is rejected, not delivered", (t) => {
  const d = dirs(t);
  const { injections } = openClaudeQueues(d.mailboxRoot, d.mailbox, () => {});
  injections.append({ text: "ok", mode: "prompt", at: 1 });
  writeFileSync(
    join(injections.directory, "0000000009-00000000-0000-4000-8000-000000000001.json"),
    JSON.stringify({ text: 5 }),
  );
  assert.deepEqual(
    injections.list().map((e) => e.value.text),
    ["ok"],
  );
});

test("remove refuses a name that is not a queue entry", (t) => {
  const d = dirs(t);
  const { injections } = openClaudeQueues(d.mailboxRoot, d.mailbox);
  assert.throws(() => injections.remove("../state.json"), /not a queue entry name/);
});

test("the shape parsers accept the written shapes and reject others", () => {
  assert.deepEqual(parseInjection({ text: "t", mode: "steer", at: 1 }), {
    text: "t",
    mode: "steer",
    at: 1,
  });
  assert.equal(parseInjection({ text: "t", mode: "other", at: 1 }), undefined);
  assert.equal(parseSettled({ sessionId: "s", stopHookActive: "no", at: 1 }), undefined);
  assert.deepEqual(parseSettled({ sessionId: "s", stopHookActive: true, at: 1, finalText: "f" }), {
    sessionId: "s",
    stopHookActive: true,
    at: 1,
    finalText: "f",
  });
});

test("an oversize record is refused with a cause and an action", (t) => {
  const d = dirs(t);
  const queue = new FileQueue({
    directory: join(d.mailbox, "q"),
    anchor: d.mailbox,
    parse: parseInjection,
  });
  assert.throws(
    () => queue.append({ text: "x".repeat(17 * 1024 * 1024), mode: "prompt", at: 1 }),
    /larger than .* Action:/,
  );
});

test("a mailbox that does not exist is refused with the action", (t) => {
  const d = dirs(t);
  assert.throws(
    () => openClaudeQueues(d.mailboxRoot, join(d.mailboxRoot, "b".repeat(32))),
    /does not exist or is not a plain directory.*Action:/,
  );
});

const WORKER = fileURLToPath(
  new URL("../../scripts/test-workers/queue-append-worker.ts", import.meta.url),
);
const PER_WORKER = 200;

function runWorker(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, ...args], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`worker exited ${code}: ${err}`)),
    );
  });
}

/** Throws unless every entry has its own sequence number and each writer's entries are in order. */
function assertUniqueAndOrdered(names: string[], texts: string[], tags: string[]): void {
  const sequences = names.map((name) => name.slice(0, 10));
  const duplicates = sequences.filter((s, i) => sequences.indexOf(s) !== i);
  assert.deepEqual(duplicates, [], "two entries share a sequence number");
  for (const tag of tags) {
    const mine = texts
      .filter((t) => t.startsWith(`${tag}:`))
      .map((t) => Number(t.slice(tag.length + 1)));
    assert.deepEqual(mine, [...mine.keys()], `the entries of ${tag} are listed in write order`);
  }
}

test("the uniqueness and order check fails on a shared sequence or a reordering (negative control)", () => {
  const a = "-00000000-0000-4000-8000-000000000000.json";
  assert.throws(
    () => assertUniqueAndOrdered([`0000000001${a}`, `0000000001${a}`], ["a:0", "b:0"], ["a", "b"]),
    /share a sequence/,
  );
  assert.throws(
    () => assertUniqueAndOrdered([`0000000001${a}`, `0000000002${a}`], ["a:1", "a:0"], ["a"]),
    /write order/,
  );
  assertUniqueAndOrdered([`0000000001${a}`, `0000000002${a}`], ["a:0", "b:0"], ["a", "b"]);
});

test("two processes appending at once get unique sequence numbers and keep their own order", async (t) => {
  const d = dirs(t);
  const { injections } = openClaudeQueues(d.mailboxRoot, d.mailbox);
  const args = [injections.directory, dirname(injections.directory)];
  await Promise.all([
    runWorker([...args, "a", String(PER_WORKER)]),
    runWorker([...args, "b", String(PER_WORKER)]),
  ]);
  const entries = injections.list();
  assert.equal(entries.length, 2 * PER_WORKER, "no entry overwrote another");
  assertUniqueAndOrdered(
    entries.map((e) => e.name),
    entries.map((e) => e.value.text),
    ["a", "b"],
  );
});

test("an append never takes the number of a claimed entry, so a restore puts it back in place", (t) => {
  const d = dirs(t);
  const { injections } = openClaudeQueues(d.mailboxRoot, d.mailbox);
  injections.append({ text: "first", mode: "prompt", at: 1 });
  const claim = injections.claim(injections.list()[0]!.name)!;
  // A new writer (no memory of the first) must skip the claimed number.
  const other = new FileQueue({
    directory: injections.directory,
    anchor: dirname(injections.directory),
    parse: parseInjection,
  });
  const second = other.append({ text: "second", mode: "prompt", at: 2 });
  assert.match(second, /^0000000002-/, "the claimed entry still holds number 1");
  injections.release(claim, "restore");
  assert.deepEqual(
    injections.list().map((e) => e.value.text),
    ["first", "second"],
  );
});

test("a restore never overwrites a file at the entry's name; the entry goes to the end", (t) => {
  const d = dirs(t);
  const { injections } = openClaudeQueues(d.mailboxRoot, d.mailbox);
  injections.append({ text: "claimed", mode: "prompt", at: 1 });
  const claim = injections.claim(injections.list()[0]!.name)!;
  // Something other than this queue wrote a file under the claimed name.
  writeFileSync(claim.from, JSON.stringify({ text: "taken", mode: "prompt", at: 2 }));
  injections.release(claim, "restore");
  assert.deepEqual(
    injections.list().map((e) => e.value.text),
    ["taken", "claimed"],
  );
  assert.ok(!readdirSync(injections.directory).some((n) => n.includes(".claimed-")));
});

test("a removed entry's name is never issued again, even by a writer with no memory of it", (t) => {
  const d = dirs(t);
  const fresh = () => openClaudeQueues(d.mailboxRoot, d.mailbox).settled; // one per Stop hook
  const first = fresh().append({
    sessionId: "s",
    stopHookActive: false,
    at: 1,
  });
  fresh().remove(first);
  const second = fresh().append({
    sessionId: "s",
    stopHookActive: false,
    at: 2,
  });
  assert.notEqual(second, first);
});

test("a claim by a name listed before the entry was consumed does not take a newer entry", (t) => {
  const d = dirs(t);
  const q = () => openClaudeQueues(d.mailboxRoot, d.mailbox).injections;
  q().append({ text: "A", mode: "prompt", at: 1 });
  const listedByRewake = q().list(); // `hook rewake` lists [A]
  const stop = q(); // the parallel `hook stop` claims and delivers A first
  stop.release(stop.claim(listedByRewake[0]!.name)!, "delivered");
  q().append({ text: "B", mode: "prompt", at: 2 }); // a fresh writer (the MCP server restarted)
  const claim = q().claim(listedByRewake[0]!.name);
  assert.equal(
    claim && JSON.parse(readFileSync(claim.claimed, "utf8")).text,
    undefined,
    "the consumed entry's name must not resolve to B",
  );
  assert.deepEqual(
    q()
      .list()
      .map((e) => e.value.text),
    ["B"],
  );
});

test("reservations left by crashed writers cost numbers, never an append", (t) => {
  const d = dirs(t);
  const { injections } = openClaudeQueues(d.mailboxRoot, d.mailbox);
  mkdirSync(injections.directory, { recursive: true });
  // More than one append's retry bound: they must be skipped, not tried one by one.
  for (let n = 1; n <= 70; n++)
    writeFileSync(join(injections.directory, `.reserve-${String(n).padStart(10, "0")}`), "");
  const name = injections.append({ text: "x", mode: "prompt", at: 1 });
  assert.match(name, /^0000000071-/);
  assert.deepEqual(
    injections.list().map((e) => e.value.text),
    ["x"],
  );
});
