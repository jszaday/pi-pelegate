// The owner's interrupt against a queued settle or an unwritten result, with the MCP server in
// this process (#453).

import assert from "node:assert/strict";
import test from "node:test";
import { FileQueue } from "../src/adapters/claude-queue.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { OWNER_SESSION_ID, SCOPE_ID } from "./support/service-harness.ts";
import { settingsWith } from "./support/store-fixtures.ts";
import {
  RUN,
  LABEL,
  fixture,
  passes,
  failSends,
  queued,
} from "./support/claude-child-settle-durability.ts";

test("an ended turn still gets its result when the interrupt is dropped as undeliverable", async (t) => {
  const f = await fixture(t);
  const { writeState } = FileMailboxStore.prototype;
  t.mock.method(FileMailboxStore.prototype, "writeState", function (
    this: FileMailboxStore,
    ...args
  ) {
    if (args[1].pendingInterrupt) throw new Error("disk full");
    return writeState.apply(this, args);
  } as typeof writeState);
  const child = await f.restart();
  await f.take();
  await f.interrupt("do this instead");
  await f.stop("the answer");
  await passes(f, child, f.w.settings.mailbox.resultWriteMaxAttempts * 2);
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer"]);
});

test("an interrupt behind a settle that waits for its retry: one result, from the correction", async (t) => {
  const f = await fixture(t);
  const child = await f.restart();
  await f.take();
  await f.stop("the answer");
  await f.drain(child);
  const append = FileMailboxStore.prototype.append;
  let fail = true;
  t.mock.method(FileMailboxStore.prototype, "append", function (this: FileMailboxStore, ...args) {
    if (fail && args[1] === "ownerMessage") return Promise.reject(new Error("disk full"));
    return append.apply(this, args as Parameters<typeof append>);
  } as typeof append);
  await f.stop("late text");
  await passes(f, child, 1);
  const next = f.w.ids.uuid();
  await f.append(next, "second task");
  await child.runtime.poll();
  await f.take();
  await f.stop("made without the correction");
  f.queues.marks.noteTurnStarted(f.w.clock.now() + 1);
  await f.w.store.append(f.mailbox, "interrupt", {
    ...f.own,
    id: f.w.ids.uuid(),
    createdAt: f.w.clock.now(),
    kind: "interrupt",
    requestId: next,
    text: "do this instead",
  });
  await child.runtime.poll();
  await child.runtime.whenIdle();
  assert.equal(
    f.queues.settled.list().length,
    2,
    "setup: abort() could not reach the queued settle",
  );
  fail = false;
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer"]);
  assert.equal(queued(f).filter((text) => text.includes("do this instead")).length, 1);
  await f.take();
  await f.stop("corrected");
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer", "corrected"]);
});

test("an interrupt that meets a queued settle of an earlier request still sends its text", async (t) => {
  const f = await fixture(t);
  const child = await f.restart();
  await f.take();
  await f.stop("the answer");
  await f.drain(child);
  // A turn after the hand-back, not read yet when the next request and its interrupt arrive.
  await f.stop("late text");
  const next = f.w.ids.uuid();
  await f.append(next, "second task");
  await child.runtime.poll();
  await f.take();
  await f.w.store.append(f.mailbox, "interrupt", {
    ...f.own,
    id: f.w.ids.uuid(),
    createdAt: f.w.clock.now(),
    kind: "interrupt",
    requestId: next,
    text: "do this instead",
  });
  await child.runtime.poll();
  await passes(f, child, 3);
  assert.equal(f.messages().length, 1, "the late turn is reported");
  assert.equal(queued(f).filter((text) => text.includes("do this instead")).length, 1);
  await f.take();
  await f.stop("corrected");
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer", "corrected"]);
});

test("a turn that ends while an interrupted result is still unwritten is reported after it", async (t) => {
  const f = await fixture(t);
  const child = await f.restart();
  await f.take();
  const append = FileMailboxStore.prototype.append;
  let fail = true;
  t.mock.method(FileMailboxStore.prototype, "append", function (this: FileMailboxStore, ...args) {
    if (fail && args[1] === "result") return Promise.reject(new Error("disk full"));
    return append.apply(this, args as Parameters<typeof append>);
  } as typeof append);
  // The interrupt's text never reaches the session, so the request ends as interrupted, with a
  // result that no settle event stands behind.
  const inject = FileQueue.prototype.append;
  t.mock.method(FileQueue.prototype, "append", function (this: FileQueue<unknown>, value: unknown) {
    if (JSON.stringify(value).includes("do this instead")) throw new Error("disk full");
    return inject.call(this, value);
  } as typeof inject);
  await f.w.store.append(f.mailbox, "interrupt", {
    version: 1,
    runId: RUN,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
    id: f.w.ids.uuid(),
    createdAt: f.w.clock.now(),
    kind: "interrupt",
    requestId: f.requestId,
    text: "do this instead",
  });
  await child.runtime.poll();
  // All but the last of the continuation's attempts, then the one that gives it up.
  await passes(f, child, f.w.settings.mailbox.resultWriteMaxAttempts - 1);
  assert.equal(f.w.store.readState(f.mailbox)!.resultError?.attempts, 1, "setup: result pending");
  await f.stop("the later turn");
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  assert.equal(f.queues.settled.list().length, 1, "kept while the result is unwritten");
  assert.deepEqual(f.results(), []);
  assert.deepEqual(f.messages(), []);
  fail = false;
  await f.drain(child);
  assert.deepEqual(
    f.w.store.list(f.mailbox, ["result"]).map((s) => (s.record as { outcome: string }).outcome),
    ["interrupted"],
  );
  assert.equal(f.messages().length, 1);
  assert.match(f.messages()[0]!, /the later turn$/);
  assert.equal(f.queues.settled.list().length, 0);
});

test("the wait for a dropped interrupt does not settle a run that giving it up settled", async (t) => {
  // One attempt: the send and then the result write are each given up at once.
  const f = await fixture(t, settingsWith({ mailbox: { resultWriteMaxAttempts: 1 } }));
  const child = await f.restart();
  await f.take();
  failSends(t);
  const append = FileMailboxStore.prototype.append;
  t.mock.method(FileMailboxStore.prototype, "append", function (this: FileMailboxStore, ...args) {
    if (args[1] === "result") return Promise.reject(new Error("disk full"));
    return append.apply(this, args as Parameters<typeof append>);
  } as typeof append);
  // The turn ends before the server has seen the interrupt.
  await f.stop("the answer");
  await f.interrupt("do this instead");
  await passes(f, child, 3);
  await f.drain(child);
  assert.deepEqual(f.results(), [], "setup: the result was given up");
  assert.deepEqual(
    f.messages().filter((text) => text.includes("closed without a result")),
    [],
    "the run is not settled a second time",
  );
  assert.match(f.messages().join(), /interrupt was not applied/);
});
