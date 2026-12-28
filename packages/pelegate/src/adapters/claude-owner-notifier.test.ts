import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Clock, IdGen, Logger, OwnerNotice } from "../ports/runtime.ts";
import type { Settings } from "../settings/schema.ts";
import { FileEvidenceStore } from "../store/evidence.ts";
import {
  ClaudeOwnerNotifier,
  holdsWholeText,
  keepWholeText,
  openChildWake,
  openOwnerWakeQueue,
  OwnerSession,
  ownerPrompt,
  ownerStop,
  parseOwnerWake,
  OWNER_REQUEUE_AFTER_MS,
  shortened,
} from "./claude-owner-notifier.ts";
import { openClaudeQueues } from "./claude-queue.ts";

function dataRoot(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-owner-wake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "pelegate");
}

const notice = (patch: Partial<OwnerNotice> = {}): OwnerNotice => ({
  kind: "result",
  content: "agent kid finished: done",
  ...patch,
});

function notifierOver(root: string, session = "s-1") {
  const queue = openOwnerWakeQueue(root, session);
  const alerts: string[] = [];
  const notifier = new ClaudeOwnerNotifier({
    queue,
    now: () => 42,
    alert: (text, level) => alerts.push(`${level}: ${text}`),
  });
  return { queue, notifier, alerts };
}

test("deliver writes the notice durably, then calls onDelivered (and not onFailed)", (t) => {
  const { queue, notifier } = notifierOver(dataRoot(t));
  const seen: string[] = [];
  let failed = 0;
  notifier.deliver(
    notice(),
    () => seen.push(...queue.list().map((e) => e.value.text)), // the file exists when the receipt fires
    () => failed++,
  );
  assert.deepEqual(seen, ["agent kid finished: done"]);
  assert.equal(failed, 0);
  assert.deepEqual(queue.list()[0]!.value, {
    text: "agent kid finished: done",
    wake: true,
    kind: "result",
    at: 42,
  });
});

test("wake false is recorded as false; absent wake means true", (t) => {
  const { queue, notifier } = notifierOver(dataRoot(t));
  notifier.deliver(notice({ wake: false, content: "quiet" }));
  notifier.deliver(notice({ content: "loud" }));
  assert.deepEqual(
    queue.list().map((e) => [e.value.text, e.value.wake]),
    [
      ["quiet", false],
      ["loud", true],
    ],
  );
});

test("a failed write calls onFailed with cause and action, never onDelivered (negative control above)", (t) => {
  const root = dataRoot(t);
  const { queue, notifier } = notifierOver(root);
  // A regular file where the queue directory must go makes the write fail.
  mkdirSync(join(root, "owner-wake"), { recursive: true });
  writeFileSync(queue.directory, "not a directory");
  let delivered = 0;
  let failure: unknown;
  notifier.deliver(
    notice(),
    () => delivered++,
    (error) => (failure = error),
  );
  assert.equal(delivered, 0);
  assert.ok(failure instanceof Error);
  assert.match(failure.message, /could not queue an owner notice/);
  assert.match(failure.message, /Action: /);
});

test("a failed write without onFailed throws, like a rejected Notifier call", (t) => {
  const root = dataRoot(t);
  const { queue, notifier } = notifierOver(root);
  mkdirSync(join(root, "owner-wake"), { recursive: true });
  writeFileSync(queue.directory, "not a directory");
  assert.throws(() => notifier.deliver(notice()), /Action: /);
});

test("alert goes to the injected sink", (t) => {
  const { notifier, alerts } = notifierOver(dataRoot(t));
  notifier.alert("careful", "warning");
  assert.deepEqual(alerts, ["warning: careful"]);
});

test("the session id cannot name a path: a hostile id stays one hashed directory under owner-wake", (t) => {
  const root = dataRoot(t);
  const queue = openOwnerWakeQueue(root, "../../../etc");
  assert.match(queue.directory, /owner-wake\/[0-9a-f]{64}$/);
  assert.ok(!queue.directory.includes(".."));
  assert.notEqual(queue.directory, openOwnerWakeQueue(root, "other").directory);
});

test("an owner-wake root that is a link out of the data root is refused with cause and action", (t) => {
  const root = dataRoot(t);
  mkdirSync(root, { recursive: true });
  const outside = mkdtempSync(join(tmpdir(), "pelegate-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(outside, join(root, "owner-wake"));
  assert.throws(() => openOwnerWakeQueue(root, "s"), /resolves outside the data root.*Action: /);
});

test("parseOwnerWake accepts the written shape and rejects a mistyped one", () => {
  assert.ok(parseOwnerWake({ text: "a", wake: false, kind: "k", at: 1 }));
  for (const bad of [null, [], { text: "a" }, { text: "a", wake: "yes", kind: "k", at: 1 }])
    assert.equal(parseOwnerWake(bad), undefined);
});

function childWake(t: TestContext) {
  const root = dataRoot(t);
  const mailboxRoot = join(root, "mailboxes");
  const mailbox = join(mailboxRoot, "a".repeat(32));
  mkdirSync(mailbox, { recursive: true });
  const queues = openClaudeQueues(mailboxRoot, mailbox);
  const warned: string[] = [];
  const wake = openChildWake({
    queues,
    dataRoot: root,
    mailbox,
    clock: { now: () => 42 } as Clock,
    logger: { warn: (m: string) => void warned.push(m) } as unknown as Logger,
    alert: () => {},
  });
  return { queues, wake, warned, mailbox };
}

test("child wake: notices go to the report queue and takeOver clears nothing", (t) => {
  const { queues, wake } = childWake(t);
  queues.injections.append({ text: "owner", mode: "steer", at: 1 });
  wake.notifier.deliver(notice());
  // A dead hook's claim, which the new server puts back.
  const claim = queues.injections.claim(queues.injections.list()[0]!.name)!;
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  renameSync(claim.claimed, claim.claimed.replace(`-${process.pid}-`, `-${dead}-`));
  wake.takeOver();
  assert.deepEqual(
    [queues.injections.list().length, queues.reports.list().map((e) => e.value.text)],
    [1, ["agent kid finished: done"]],
  );
});

test("child wake: mustHold covers any waking text in any state, and a later turn", (t) => {
  const { queues, wake } = childWake(t);
  wake.notifier.deliver(notice({ wake: false }));
  assert.equal(wake.mustHold(10), false, "a quiet report holds nothing");
  wake.notifier.deliver(notice());
  assert.equal(wake.mustHold(10), true, "queued report");
  queues.reports.clear();
  assert.equal(wake.mustHold(10), false, "negative control");
  const name = queues.injections.append({
    text: "owner",
    mode: "steer",
    at: 1,
  });
  assert.equal(wake.mustHold(10), true, "queued owner text");
  const claim = queues.injections.claim(name)!;
  assert.equal(wake.mustHold(10), true, "claimed");
  queues.injections.launch(claim, "abc", 1);
  assert.equal(wake.mustHold(10), true, "in flight");
  queues.injections.acknowledge(() => true);
  assert.equal(wake.mustHold(10), false);
  queues.marks.noteTurnStarted(20);
  assert.equal(wake.mustHold(10), true, "a turn started after the settle");
  assert.equal(wake.mustHold(30), false, "the turn that ended at 30 is that one");
  assert.equal(wake.mustHold(undefined), false);
});

test("child wake: pendingSince is when the oldest pending waking text was queued", (t) => {
  const { queues, wake } = childWake(t);
  const report = (at: number, waking: boolean) =>
    queues.reports.append({ text: "r", wake: waking, kind: "result", at });
  assert.equal(wake.pendingSince(), undefined);
  report(1, false);
  assert.equal(wake.pendingSince(), undefined, "a quiet report is not pending");
  report(9, true);
  assert.equal(wake.pendingSince(), 9);
  const name = queues.injections.append({
    text: "owner",
    mode: "steer",
    at: 4,
  });
  assert.equal(wake.pendingSince(), 4);
  queues.injections.launch(queues.injections.claim(name)!, "abc", 100);
  assert.equal(wake.pendingSince(), 4, "in flight keeps when it was queued");
  queues.injections.acknowledge(() => true);
  assert.equal(wake.pendingSince(), 9);
});

test("child wake: turnRunning follows the marks", (t) => {
  const { queues, wake } = childWake(t);
  assert.equal(wake.turnRunning(), false);
  queues.marks.noteTurnStarted(1);
  assert.equal(wake.turnRunning(), true);
  queues.marks.noteTurnEnded(2);
  assert.equal(wake.turnRunning(), false);
});

test("child wake: noteWaiting sets and removes the flag, and warns with an action on failure", (t) => {
  const { queues, wake, warned, mailbox } = childWake(t);
  wake.noteWaiting(true);
  assert.equal(queues.marks.waiting(), true);
  wake.noteWaiting(false);
  assert.equal(queues.marks.waiting(), false);
  assert.deepEqual(warned, []);
  rmSync(mailbox, { recursive: true });
  wake.noteWaiting(true);
  assert.match(warned[0]!, /could not record .*Action: /);
});

test(
  "child wake: a text that cannot be read holds the result and counts as long pending",
  { skip: process.getuid?.() === 0 ? "root ignores file modes" : false },
  (t) => {
    const { queues, wake } = childWake(t);
    const name = queues.injections.append({
      text: "owner",
      mode: "steer",
      at: 9,
    });
    chmodSync(join(queues.injections.directory, name), 0);
    assert.equal(wake.mustHold(undefined), true);
    assert.equal(wake.pendingSince(), 0);
  },
);

// ---- what an owner's hooks share about a session (#452) ------------------------------------------

/** One entry of the wake queue in flight since `since` under a delivery id of `session`. */
function inFlight(
  queue: ReturnType<typeof openOwnerWakeQueue>,
  session: OwnerSession,
  since: number,
) {
  const name = queue.append({ text: "printed", wake: true, kind: "result", at: since });
  const id = session.newDeliveryId();
  queue.launch(queue.claim(name)!, id, since);
  return id;
}

const queued = (queue: ReturnType<typeof openOwnerWakeQueue>) => queue.list().length;

test("an entry in flight is queued again only when no turn runs, and that withdraws the marks", (t) => {
  const root = dataRoot(t);
  const session = new OwnerSession(root, "s-1");
  const queue = openOwnerWakeQueue(root, "terminal:x");
  session.begin(queue.directory, undefined, 0);
  session.noteTurn("started", 1);
  session.noteTurn("ended", 2);
  session.noteTurn("started", 3);
  inFlight(queue, session, 1000);
  session.recover(1000 + 60_000, queue);
  assert.equal(queued(queue), 0, "a running turn may still take it in");
  session.noteTurn("ended", 70_000);
  session.recover(70_000 + 29_999, queue);
  assert.equal(queued(queue), 0, "the wait counts from the turn end too");
  assert.equal(session.confirms(), true);
  session.recover(70_000 + 30_000, queue);
  assert.equal(queued(queue), 1);
  assert.equal(session.confirms(), false, "the next print is deleted once written");
});

test("a SessionStart withdraws its own session's marks only, and compact keeps them", (t) => {
  const root = dataRoot(t);
  const queue = openOwnerWakeQueue(root, "terminal:x");
  const marked = (id: string) => {
    const session = new OwnerSession(root, id);
    session.begin(queue.directory, undefined, 0);
    session.noteTurn("started", 1);
    session.noteTurn("ended", 2);
    return session;
  };
  const first = marked("first");
  // A second or nested session in the same terminal.
  new OwnerSession(root, "nested").begin(queue.directory, "startup", 10);
  assert.equal(first.confirms(), true);
  first.begin(queue.directory, "compact", 11);
  assert.equal(first.confirms(), true);
  first.begin(queue.directory, "resume", 12);
  assert.equal(first.confirms(), false);
});

test("a turn left running by an earlier session of the wake queue does not hold its texts", (t) => {
  const root = dataRoot(t);
  const queue = openOwnerWakeQueue(root, "terminal:x");
  const old = new OwnerSession(root, "old");
  old.begin(queue.directory, "startup", 0);
  old.noteTurn("started", 1);
  old.noteTurn("ended", 2);
  old.noteTurn("started", 3);
  inFlight(queue, old, 1000);
  const next = new OwnerSession(root, "new");
  next.begin(queue.directory, "compact", 10);
  next.recover(1000 + 60_000, queue);
  assert.equal(queued(queue), 0, "as far as is known, the turn still runs");
  next.begin(queue.directory, "clear", 10);
  next.recover(1000 + 60_000, queue);
  assert.equal(queued(queue), 1);
});

test("one mark alone does not make a session confirming", (t) => {
  for (const edge of ["started", "ended"] as const) {
    const root = dataRoot(t);
    const session = new OwnerSession(root, "s-1");
    session.begin(openOwnerWakeQueue(root, "terminal:x").directory, "startup", 0);
    session.noteTurn(edge, 1);
    assert.equal(session.confirms(), false, edge);
  }
});

test("what a dead hook had claimed is put back, in both queues", (t) => {
  const root = dataRoot(t);
  const session = new OwnerSession(root, "s-1");
  const queue = openOwnerWakeQueue(root, "terminal:x");
  session.begin(queue.directory, "startup", 0);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const strand = (directory: string, name: string) =>
    renameSync(
      join(directory, name),
      join(directory, `${name}.claimed-${dead}-00000000-0000-4000-8000-000000000000`),
    );
  strand(queue.directory, queue.append({ text: "notice", wake: true, kind: "result", at: 1 }));
  strand(session.peer.directory, session.peer.append({ text: "hi", mode: "prompt", at: 1 }));
  assert.deepEqual([queue.list().length, session.peer.list().length], [0, 0], "setup");
  session.recover(1, queue);
  assert.deepEqual([queue.list().length, session.peer.list().length], [1, 1]);
});

/** A session with one peer message and one notice in flight under one delivery id. */
function delivery(t: TestContext) {
  const root = dataRoot(t);
  const session = new OwnerSession(root, "s-1");
  const queue = openOwnerWakeQueue(root, "terminal:x");
  session.begin(queue.directory, "startup", 0);
  const name = session.peer.append({ text: "hi", mode: "prompt", at: 1, id: "record-1" });
  const id = inFlight(queue, session, 1);
  session.peer.launch(session.peer.claim(name)!, id, 1);
  return { root, session, queue, id };
}

test("a hook killed between the record of a confirmed peer message and its removal repeats nothing", (t) => {
  for (const next of ["watch", "mark"] as const) {
    const x = delivery(t);
    const acknowledge = x.session.peer.acknowledge.bind(x.session.peer);
    x.session.peer.acknowledge = () => {
      throw new Error("killed");
    };
    assert.throws(() => x.session.confirm((id) => id === x.id, x.queue), /killed/);
    x.session.peer.acknowledge = acknowledge;
    assert.ok(
      x.session.peer.has(() => true),
      "setup: still in flight",
    );
    if (next === "watch") x.session.recover(1 + 60_000, x.queue);
    else x.session.marked("record-1", x.queue);
    assert.equal(
      x.session.peer.has(() => true),
      false,
      next,
    );
    assert.equal(
      x.queue.has(() => true),
      false,
      next,
    );
  }
});

test("a prompt confirms even when the turn start cannot be marked", (t) => {
  const x = delivery(t);
  // A directory where the mark belongs: the write fails.
  mkdirSync(join(x.session.directory, "turn-started"));
  assert.throws(() =>
    ownerPrompt({
      dataRoot: x.root,
      sessionId: "s-1",
      prompt: `message ${x.id} follows`,
      now: 2,
      warn: assert.fail,
    }),
  );
  assert.equal(
    x.queue.has(() => true),
    false,
  );
  assert.deepEqual(x.session.delivered(), ["record-1"]);
});

test("the turn hooks write nothing for a session that no watch served", (t) => {
  const root = dataRoot(t);
  ownerPrompt({ dataRoot: root, sessionId: "s-1", prompt: "hi", now: 1, warn: assert.fail });
  ownerStop({ dataRoot: root, sessionId: "s-1", now: 2 });
  assert.equal(existsSync(root), false);
});

test("a prompt deletes what it holds the delivery id of, and nothing else", (t) => {
  const root = dataRoot(t);
  const session = new OwnerSession(root, "s-1");
  const queue = openOwnerWakeQueue(root, "terminal:x");
  session.begin(queue.directory, "startup", 0);
  const id = inFlight(queue, session, 1);
  const prompt = (text: string) =>
    ownerPrompt({ dataRoot: root, sessionId: "s-1", prompt: text, now: 2, warn: assert.fail });
  prompt("something else");
  assert.ok(queue.has(() => true));
  prompt(`pelegate: delivered message ${id} follows`);
  assert.equal(
    queue.has(() => true),
    false,
  );
});

test("a confirmed peer message is remembered for its processed mark", (t) => {
  const root = dataRoot(t);
  const session = new OwnerSession(root, "s-1");
  session.begin(openOwnerWakeQueue(root, "terminal:x").directory, undefined, 0);
  const name = session.peer.append({ text: "hi", mode: "prompt", at: 1, id: "record-1" });
  const id = session.newDeliveryId();
  session.peer.launch(session.peer.claim(name)!, id, 1);
  assert.equal(session.holds("record-1"), true);
  assert.deepEqual(session.delivered(), []);
  session.confirm((other) => other === id, undefined);
  assert.deepEqual(session.delivered(), ["record-1"]);
  assert.equal(session.holds("record-1"), true, "not queued again before its mark is saved");
  session.marked("record-1", undefined);
  assert.equal(session.holds("record-1"), false);
});

/** A registered session with one text in flight that it printed at time 10. */
function registered(t: TestContext) {
  const root = dataRoot(t);
  const session = new OwnerSession(root, "s-1");
  const queue = openOwnerWakeQueue(root, "terminal:x");
  session.begin(queue.directory, "startup", 0, true);
  queue.append({ text: "hi", wake: true, kind: "result", at: 1 });
  const print = () => {
    const id = session.newDeliveryId();
    queue.launch(queue.claim(queue.list()[0]!.name)!, id, 10);
    return id;
  };
  return { root, session, queue, id: print(), print };
}

test("a registered session keeps a text from the first turn on; an old registration does not", (t) => {
  const x = registered(t);
  assert.equal(x.session.confirms(), true);
  x.session.begin(x.queue.directory, undefined, 1, false);
  assert.equal(x.session.confirms(), false, "old registration");
});

for (const hooks of ["neither", "stop only"] as const)
  test(`registered with ${hooks} of the turn hooks, a text is repeated once and not for ever`, (t) => {
    const x = registered(t);
    if (hooks === "stop only") x.session.noteTurn("ended", 20);
    x.session.recover(OWNER_REQUEUE_AFTER_MS + 100, x.queue);
    assert.equal(x.queue.list().length, 1, "queued again");
    x.session.begin(x.queue.directory, undefined, 2, true);
    assert.equal(x.session.confirms(), false, "so it is deleted once written");
    x.session.begin(x.queue.directory, "compact", 3, true);
    assert.equal(x.session.confirms(), false, "compaction is the same session");
    x.session.begin(x.queue.directory, "clear", 4, true);
    assert.equal(x.session.confirms(), true, "a new conversation starts over");
  });

test("in the first turn of a registered session a started turn holds its texts", (t) => {
  const x = registered(t);
  x.session.noteTurn("started", 20);
  x.session.recover(OWNER_REQUEUE_AFTER_MS * 2, x.queue);
  assert.equal(x.queue.list().length, 0, "still in flight");
  x.session.noteTurn("ended", 30);
  x.session.recover(OWNER_REQUEUE_AFTER_MS * 2, x.queue);
  assert.equal(x.queue.list().length, 1, "negative control: the turn ended");
});

test("another session's start does not end the wait for this session's own running turn", (t) => {
  const x = registered(t);
  x.session.noteTurn("started", 20);
  x.session.noteTurn("ended", 30);
  x.session.noteTurn("started", 40);
  const other = new OwnerSession(x.root, "s-2");
  other.begin(x.queue.directory, "startup", 50, true);
  x.session.recover(OWNER_REQUEUE_AFTER_MS * 2, x.queue);
  assert.equal(x.queue.list().length, 0, "its own turn still runs");
  other.recover(OWNER_REQUEUE_AFTER_MS * 2, x.queue);
  assert.equal(x.queue.list().length, 1, "negative control: for the other it has ended");
});

test("a shortened text keeps within the limit and does not split a character", () => {
  for (let max = 400; max < 404; max++) {
    const text = shortened(
      "\u{1F600}".repeat(400),
      max,
      "The whole text is in /full.txt; read that file.",
    );
    assert.ok(text.length <= max);
    // A lone surrogate does not survive UTF-8.
    assert.equal(Buffer.from(text, "utf8").toString("utf8"), text, String(max));
    assert.doesNotMatch(text, /<\/pelegate>/, "no envelope was open");
  }
});

/** An evidence store on `root` with the default settings. */
function evidenceStore(root: string, patch: Record<string, unknown> = {}) {
  const settings = {
    evidence: { snapshotMaxBytes: 1_048_576, ...patch },
  } as unknown as Settings;
  return new FileEvidenceStore({
    root: join(root, "evidence"),
    settings: () => settings,
    clock: { now: () => 1 } as Clock,
    ids: { uuid: randomUUID } as IdGen,
  });
}

const EVIDENCE_REF = /read_evidence, ref "([0-9a-f-]{36})"/;
const RETENTION = 1000;
const AT_ONE = { now: () => 1, retentionMs: RETENTION };
const idIn = (sentence: string) => EVIDENCE_REF.exec(sentence)![1]!;

test("a long entry whose whole text cannot be kept goes out cut and says so, ahead of the rest", (t) => {
  const root = dataRoot(t);
  const session = new OwnerSession(root, "s-1");
  const queue = openOwnerWakeQueue(root, "terminal:x");
  queue.append({ text: "x".repeat(2000), wake: true, kind: "result", at: 1 });
  queue.append({ text: "short question", wake: true, kind: "result", at: 2 });
  // A file where the evidence directory belongs.
  writeFileSync(join(root, "evidence"), "");
  const keep = keepWholeText(evidenceStore(root), queue.directory, AT_ONE);
  const source = session.bounded(queue, 1000, keep);
  const [long, short] = source.list();
  assert.match(long!.value.text, /^x+\n\n\[pelegate: .*could not be stored.*Action: /);
  assert.doesNotMatch(long!.value.text, EVIDENCE_REF);
  assert.ok(long!.value.text.length <= 1000);
  assert.equal(short!.value.text, "short question");
  source.launch(source.claim(long!.name)!, "abc", 1);
});

test("a cut text over evidence.snapshotMaxBytes, NUL bytes and all, is stored whole", (t) => {
  const root = dataRoot(t);
  const queue = openOwnerWakeQueue(root, "terminal:x");
  const store = evidenceStore(root, { snapshotMaxBytes: 4096 });
  const whole = `${"x\n".repeat(5000)}a\0b\0THE END`;
  const keep = keepWholeText(store, queue.directory, AT_ONE);
  const sentence = keep(whole);
  assert.match(sentence, /NUL characters \(2\) are shown there as ␀\./);
  const content = readFileSync(join(root, "evidence", idIn(sentence), "content"), "utf8");
  assert.equal(content, whole.replaceAll("\0", "␀"));
  assert.doesNotMatch(keep("plain"), /NUL/);
});

test("a long entry is hashed and stored once by a watch, not at every poll", (t) => {
  const root = dataRoot(t);
  const queue = openOwnerWakeQueue(root, "terminal:x");
  queue.append({ text: "x".repeat(2000), wake: false, kind: "result", at: 1 });
  const keep = keepWholeText(evidenceStore(root), queue.directory, AT_ONE);
  let kept = 0;
  const source = new OwnerSession(root, "s-1").bounded(queue, 1000, (text) => {
    kept++;
    return keep(text);
  });
  const first = source.list()[0]!.value.text;
  assert.equal(source.list()[0]!.value.text, first);
  assert.equal(kept, 1);
});

test("a later watch reuses a young snapshot and stores an old one anew; a marker outlives it", (t) => {
  const root = dataRoot(t);
  const queue = openOwnerWakeQueue(root, "terminal:x");
  const store = evidenceStore(root);
  let now = 0;
  let stored = 0;
  const counting = {
    storeText: (name: string, content: string, maxBytes: number) => {
      stored++;
      return store.storeText(name, content, maxBytes);
    },
    has: (id: string) => store.has(id),
  };
  const age = { now: () => now, retentionMs: RETENTION };
  const keep = (text: string) => idIn(keepWholeText(counting, queue.directory, age)(text));
  const first = keep("whole");
  now = RETENTION / 2 - 1;
  assert.equal(keep("whole"), first);
  assert.equal(stored, 1);
  now = RETENTION / 2;
  const second = keep("whole");
  assert.notEqual(second, first);
  assert.equal(stored, 2);
  // Cleanup removes a snapshot; storing another text keeps its marker, until it is long expired.
  rmSync(join(root, "evidence", first), { recursive: true });
  now = RETENTION * 2 - 1;
  keep("another");
  assert.equal(holdsWholeText(queue.directory, first), true);
  now = RETENTION * 2;
  keep("a third");
  assert.equal(holdsWholeText(queue.directory, first), false);
  assert.equal(holdsWholeText(queue.directory, second), true, "its snapshot is still there");
});

test("only the queue a text was cut for holds it, and only under an evidence id", (t) => {
  const root = dataRoot(t);
  const queue = openOwnerWakeQueue(root, "terminal:x");
  const other = openOwnerWakeQueue(root, "terminal:y");
  const id = idIn(keepWholeText(evidenceStore(root), queue.directory, AT_ONE)("whole"));
  assert.equal(holdsWholeText(queue.directory, id), true);
  assert.equal(holdsWholeText(other.directory, id), false);
  // Each would be a file that exists if the id were joined to a path unchecked.
  for (const ref of ["", ".", "..", `../granted/${id}`, `${id}/..`])
    assert.equal(holdsWholeText(queue.directory, ref), false, JSON.stringify(ref));
});
