// A settle whose result or message cannot be written, or that cannot be handled yet, stays queued
// across retries and restarts, and a late one answers no newer request (#453). Also which request
// the Stop hook records for a turn.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { waitFor } from "./support/wait.ts";
import { SESSION, fixture, kill, passes } from "./support/claude-child-settle-durability.ts";

test("the event stays queued while the result cannot be written", async (t) => {
  const f = await fixture(t);
  const child = await f.restart();
  await f.take();
  const append = FileMailboxStore.prototype.append;
  let fail = true;
  t.mock.method(FileMailboxStore.prototype, "append", function (this: FileMailboxStore, ...args) {
    if (fail && args[1] === "result") return Promise.reject(new Error("disk full"));
    return append.apply(this, args as Parameters<typeof append>);
  } as typeof append);
  await f.stop("the answer");
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  await f.stop("another turn");
  await f.w.clock.advanceAsync(300);
  assert.equal(f.queues.settled.list().length, 2, "neither is forgotten");
  assert.deepEqual(f.results(), []);
  fail = false;
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer"]);
  assert.match(f.messages().join(), /another turn$/);
});

test("a request whose result failed once is kept for the queued event after a restart", async (t) => {
  const f = await fixture(t);
  const child = await f.restart();
  await f.take();
  const append = FileMailboxStore.prototype.append;
  let fail = true;
  t.mock.method(FileMailboxStore.prototype, "append", function (this: FileMailboxStore, ...args) {
    if (fail && args[1] === "result") return Promise.reject(new Error("disk full"));
    return append.apply(this, args as Parameters<typeof append>);
  } as typeof append);
  await f.stop("the answer");
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  assert.equal(f.w.store.readState(f.mailbox)!.resultError?.attempts, 1, "setup: one failure");
  await child.close();
  fail = false;
  await f.drain(await f.restart());
  assert.deepEqual(f.results(), ["the answer"]);
  assert.equal(f.w.store.readState(f.mailbox)!.resultError, undefined);
});

test("a late turn does not answer a request that arrived before the restart", async (t) => {
  const f = await fixture(t);
  const first = await f.spawnServer();
  await f.take();
  await f.stop("the answer");
  await waitFor(() => f.queues.settled.list().length === 0 && f.results().length === 1, {
    what: "the first turn to be handled",
  });
  await kill(first);
  const server = await f.spawnServer("before-message");
  await f.stop("late text");
  await f.died(server);
  const next = f.w.ids.uuid();
  await f.append(next, "second task");
  const child = await f.restart();
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer"]);
  assert.equal(f.messages().length, 1);
  assert.match(f.messages()[0]!, /late text$/);
  assert.equal(f.w.store.readState(f.mailbox)!.activeRequestId, next);
  // The newer request is still answered by its own turn.
  await f.take();
  await f.stop("second answer");
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer", "second answer"]);
});

test("the Stop hook records which request the turn belongs to", async (t) => {
  const f = await fixture(t);
  await f.stop("one");
  writeFileSync(join(f.mailbox, "state.json"), "{not json");
  const errors: string[] = [];
  await f.stop("two", (message) => errors.push(message));
  assert.deepEqual(
    f.queues.settled.list().map((event) => event.value.requestId),
    [f.requestId, undefined],
  );
  assert.match(errors.join(), /which request this turn belongs to.*Action:/);
});

test("a late turn stays queued while its message cannot be written", async (t) => {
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
  // More polls than the adapter allows without settings.
  await passes(f, child, 8);
  assert.equal(f.queues.settled.list().length, 1);
  fail = false;
  await f.drain(child);
  assert.equal(f.messages().length, 1);
  assert.match(f.messages()[0]!, /after its result was handed back.*\n.*late text/s);
});

test("the event stays queued when neither the result nor its failure can be recorded", async (t) => {
  const f = await fixture(t);
  const { append, writeState } = FileMailboxStore.prototype;
  let fail = true;
  t.mock.method(FileMailboxStore.prototype, "append", function (this: FileMailboxStore, ...args) {
    if (fail && args[1] === "result") return Promise.reject(new Error("disk full"));
    return append.apply(this, args as Parameters<typeof append>);
  } as typeof append);
  t.mock.method(FileMailboxStore.prototype, "writeState", function (
    this: FileMailboxStore,
    ...args
  ) {
    if (fail && args[1].resultError) throw new Error("disk full");
    return writeState.apply(this, args);
  } as typeof writeState);
  const child = await f.restart();
  await f.take();
  await f.stop("the answer");
  // Past one whole budget of result writes.
  await passes(f, child, f.w.settings.mailbox.resultWriteMaxAttempts + 2);
  assert.equal(f.queues.settled.list().length, 1);
  fail = false;
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer"]);
});

test("a late turn of a request that never got a result does not claim one was handed back", async (t) => {
  const f = await fixture(t);
  const child = await f.restart();
  await f.take();
  await f.stop("the answer");
  await f.drain(child);
  f.queues.settled.append({
    sessionId: SESSION,
    requestId: randomUUID(),
    finalText: "orphaned",
    stopHookActive: false,
    at: f.w.clock.now(),
  });
  await f.drain(child);
  assert.equal(f.messages().length, 1);
  assert.match(f.messages()[0]!, /closed without a result.*\n.*orphaned/s);
  assert.doesNotMatch(f.messages()[0]!, /handed back/);
});

test("a settle queued before startup ends waits for the runtime", async (t) => {
  const f = await fixture(t);
  let answer!: () => void;
  const gate = new Promise<void>((resolve) => (answer = resolve));
  const get = f.w.hc.get.bind(f.w.hc);
  t.mock.method(f.w.hc, "get", async (...args: Parameters<typeof get>) => {
    await gate;
    return get(...args);
  });
  // An earlier server delivered the request; the gate only holds this process's startup.
  await kill(await f.spawnServer());
  await f.take();
  await f.stop("the answer");
  const child = f.open();
  await f.w.clock.advanceAsync(1000);
  assert.equal(f.queues.settled.list().length, 1);
  answer();
  await child.started;
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer"]);
});
