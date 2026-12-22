import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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
