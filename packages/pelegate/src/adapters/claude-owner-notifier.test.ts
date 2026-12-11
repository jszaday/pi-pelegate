import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { OwnerNotice } from "../ports/runtime.ts";
import {
  ClaudeOwnerNotifier,
  openOwnerWakeQueue,
  parseOwnerWake,
} from "./claude-owner-notifier.ts";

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
