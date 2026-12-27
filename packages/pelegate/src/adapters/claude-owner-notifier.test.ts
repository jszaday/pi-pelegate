import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Clock, Logger, OwnerNotice } from "../ports/runtime.ts";
import {
  ClaudeOwnerNotifier,
  openChildWake,
  openOwnerWakeQueue,
  parseOwnerWake,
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
