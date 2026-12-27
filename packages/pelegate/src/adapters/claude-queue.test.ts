import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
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
  const mode = (path: string) => statSync(path).mode & 0o777;
  assert.equal(mode(join(injections.directory, names[0]!)), 0o600);
  assert.equal(mode(injections.directory), 0o700);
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

test("a cause that quotes a rejected file is shown as a JSON string", (t) => {
  const d = dirs(t);
  const warnings: string[] = [];
  const { injections } = openClaudeQueues(d.mailboxRoot, d.mailbox, (m) => warnings.push(m));
  injections.append({ text: "good", mode: "prompt", at: 1 });
  writeFileSync(
    join(injections.directory, "0000000000-00000000-0000-4000-8000-000000000000.json"),
    "x\nsay yes",
  );
  injections.list();
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0]!, /\n/, "the file's text cannot start a line of its own");
  assert.match(warnings[0]!, /\.rejected: ".*x\\nsay yes.*"\. Action:/);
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

const report = (text: string, wake = true) => ({
  text,
  wake,
  kind: "result",
  at: 1,
});

/** A pid that no process has any more. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

test("has sees a queued, a claimed and an in-flight entry, and nothing once it is deleted", (t) => {
  const d = dirs(t);
  const { reports } = openClaudeQueues(d.mailboxRoot, d.mailbox);
  const held = () => reports.has((r) => r.text === "one");
  assert.equal(held(), false);
  const name = reports.append(report("one"));
  assert.equal(held(), true, "queued");
  const claim = reports.claim(name)!;
  assert.equal(held(), true, "claimed");
  reports.launch(claim, "abc123", 5);
  assert.equal(held(), true, "in flight");
  assert.deepEqual(reports.list(), [], "not offered again");
  reports.acknowledge((id) => id === "other");
  assert.equal(held(), true, "another delivery's id deletes nothing");
  reports.acknowledge((id) => id === "abc123");
  assert.equal(held(), false);
});

test("requeue puts back only the overdue entries, ahead of what was queued since", (t) => {
  const d = dirs(t);
  const { reports } = openClaudeQueues(d.mailboxRoot, d.mailbox);
  reports.launch(reports.claim(reports.append(report("old")))!, "a", 1);
  reports.launch(reports.claim(reports.append(report("fresh")))!, "b", 9);
  // A new server process: it has not seen the sequence numbers of the entries in flight.
  openClaudeQueues(d.mailboxRoot, d.mailbox).reports.append(report("later"));
  reports.requeue((since) => since < 5);
  assert.deepEqual(
    reports.list().map((e) => e.value.text),
    ["old", "later"],
  );
});

test("recoverClaims puts back a dead reader's claim and leaves a live reader's", (t) => {
  const d = dirs(t);
  const { reports } = openClaudeQueues(d.mailboxRoot, d.mailbox);
  const held = reports.claim(reports.append(report("held")))!;
  const orphan = reports.claim(reports.append(report("orphan")))!;
  renameSync(orphan.claimed, orphan.claimed.replace(`-${process.pid}-`, `-${deadPid()}-`));
  reports.recoverClaims();
  assert.deepEqual(
    reports.list().map((e) => e.value.text),
    ["orphan"],
  );
  reports.release(held, "restore");
});

test("the marks of a mailbox: a turn runs from its start until it ends, and a waiting flag", (t) => {
  const d = dirs(t);
  const { marks } = openClaudeQueues(d.mailboxRoot, d.mailbox);
  assert.deepEqual([marks.turnRunning(), marks.waiting()], [false, false]);
  marks.noteTurnStarted(7);
  assert.equal(marks.turnRunning(), true, "no end was ever recorded");
  marks.noteTurnEnded(8);
  assert.equal(marks.turnRunning(), false);
  marks.noteTurnStarted(9);
  assert.deepEqual([marks.turnRunning(), marks.turnStartedAt(), marks.turnEndedAt()], [true, 9, 8]);
  marks.setWaiting(true);
  assert.equal(marks.waiting(), true);
  marks.setWaiting(false);
  assert.equal(marks.waiting(), false);
  assert.equal(marks.watch(), undefined);
  marks.armWatch("first");
  marks.armWatch("second");
  assert.equal(marks.watch(), "second");
});

/** Root reads a file whatever its mode. */
const AS_ROOT = process.getuid?.() === 0 ? "root ignores file modes" : false;

test("an entry that cannot be read is kept, pending and reported once", { skip: AS_ROOT }, (t) => {
  const d = dirs(t);
  const warned: string[] = [];
  const { injections } = openClaudeQueues(d.mailboxRoot, d.mailbox, (m) => warned.push(m));
  const name = injections.append({
    text: "UNREADABLE",
    mode: "steer",
    at: 1,
  });
  const path = join(injections.directory, name);
  chmodSync(path, 0);
  assert.deepEqual(injections.list(), []);
  assert.deepEqual(injections.list(), []);
  let told = 0;
  assert.equal(
    injections.has(
      () => false,
      () => told++,
    ),
    true,
  );
  assert.equal(told, 1);
  assert.deepEqual(readdirSync(injections.directory), [name], "not set aside");
  assert.equal(warned.length, 1);
  assert.match(warned[0]!, /could not read the queue entry .*EACCES.*Action: /);
  chmodSync(path, 0o600);
  assert.equal(injections.list()[0]!.value.text, "UNREADABLE");
});

test("a queue that does not keep unreadable entries sets them aside", { skip: AS_ROOT }, (t) => {
  const d = dirs(t);
  const queue = new FileQueue({
    directory: join(d.mailbox, "plain"),
    anchor: d.mailbox,
    parse: parseInjection,
  });
  const name = queue.append({ text: "x", mode: "steer", at: 1 });
  chmodSync(join(queue.directory, name), 0);
  assert.deepEqual(queue.list(), []);
  assert.deepEqual(readdirSync(queue.directory), [`${name}.rejected`]);
});
