import assert from "node:assert/strict";
import test from "node:test";
// pelegate-real-time: these tests check the production node clock itself
import { createNodeClock } from "../../src/adapters/node-clock.ts";
import { FakeClock } from "./fake-clock.ts";
import { FakeIds } from "./fake-ids.ts";

test("fake clock fires timers in due order, ties in scheduling order", () => {
  const clock = new FakeClock(1000);
  const fired: string[] = [];
  clock.setTimeout(() => fired.push(`c@${clock.now()}`), 30);
  clock.setTimeout(() => fired.push(`a@${clock.now()}`), 10);
  clock.setTimeout(() => fired.push(`b@${clock.now()}`), 10);
  clock.advance(9);
  assert.deepEqual(fired, []);
  assert.equal(clock.now(), 1009);
  clock.advance(100);
  assert.deepEqual(fired, ["a@1010", "b@1010", "c@1030"]);
  assert.equal(clock.now(), 1109);
  assert.equal(clock.pending, 0);
});

test("fake clock runs intervals until cancelled and honours cancel", () => {
  const clock = new FakeClock();
  const ticks: number[] = [];
  const h = clock.setInterval(() => {
    ticks.push(clock.now());
    if (ticks.length === 3) h.cancel();
  }, 5);
  const never = clock.setTimeout(() => ticks.push(-1), 7);
  never.cancel();
  never.cancel();
  clock.advance(100);
  assert.deepEqual(ticks, [5, 10, 15]);
  assert.equal(clock.pending, 0);
});

test("fake clock fires a timer scheduled by a callback within the same advance", () => {
  const clock = new FakeClock();
  const fired: number[] = [];
  clock.setTimeout(() => {
    fired.push(clock.now());
    clock.setTimeout(() => fired.push(clock.now()), 5);
  }, 5);
  clock.advance(10);
  assert.deepEqual(fired, [5, 10]);
});

test("fake clock sleep resolves on advance and rejects on abort", async () => {
  const clock = new FakeClock();
  const order: string[] = [];
  const slept = clock.sleep(20).then(() => order.push(`woke@${clock.now()}`));
  await clock.advanceAsync(19);
  assert.deepEqual(order, []);
  await clock.advanceAsync(1);
  await slept;
  assert.deepEqual(order, ["woke@20"]);

  const ac = new AbortController();
  const aborted = clock.sleep(50, ac.signal);
  ac.abort(new Error("cancelled by test"));
  await assert.rejects(aborted, /cancelled by test/);
  assert.equal(clock.pending, 0, "aborting cancels the timer");
  await assert.rejects(clock.sleep(1, ac.signal), /cancelled by test/);
});

test("fake clock advanceAsync lets awaited sleeps chain", async () => {
  const clock = new FakeClock();
  const seen: number[] = [];
  const loop = (async () => {
    for (let i = 0; i < 3; i++) {
      await clock.sleep(10);
      seen.push(clock.now());
    }
  })();
  await clock.advanceAsync(30);
  await loop;
  assert.deepEqual(seen, [10, 20, 30]);
});

test("fake clock refuses negative time", () => {
  const clock = new FakeClock();
  assert.throws(() => clock.advance(-1), /non-negative/);
  assert.throws(() => clock.setInterval(() => {}, 0), /positive interval/);
});

test("fake ids are deterministic lowercase UUIDs", () => {
  const ids = new FakeIds();
  assert.equal(ids.uuid(), "00000000-0000-4000-8000-000000000001");
  assert.equal(ids.uuid(), "00000000-0000-4000-8000-000000000002");
  assert.equal(ids.issued.length, 2);
});

test("node clock sleeps, cancels and aborts", async () => {
  const clock = createNodeClock();
  const before = clock.now();
  await clock.sleep(1);
  assert.ok(clock.now() >= before);

  let fired = false;
  clock.setTimeout(() => (fired = true), 1).cancel();
  await clock.sleep(5);
  assert.equal(fired, false);

  const ac = new AbortController();
  const p = clock.sleep(60_000, ac.signal);
  ac.abort();
  await assert.rejects(p, { name: "AbortError" });
});

test("node clock sleep(0) yields with setImmediate, not a clamped timer", async (t) => {
  const clock = createNodeClock();
  const timers = t.mock.method(globalThis, "setTimeout");
  const immediates = t.mock.method(globalThis, "setImmediate");
  await clock.sleep(0);
  assert.equal(timers.mock.callCount(), 0);
  assert.equal(immediates.mock.callCount(), 1);
  // A positive delay still uses a timer.
  await clock.sleep(1);
  assert.equal(timers.mock.callCount(), 1);
  assert.equal(immediates.mock.callCount(), 1);
});

test("node clock sleep(0) lets an already-ready I/O callback run first, then resolves", async () => {
  const clock = createNodeClock();
  const order: string[] = [];
  setImmediate(() => order.push("earlier immediate"));
  await clock.sleep(0);
  order.push("sleep");
  assert.deepEqual(order, ["earlier immediate", "sleep"]);
});

test("node clock sleep(0) rejects on an aborted signal and on abort while waiting", async (t) => {
  const clock = createNodeClock();
  const done = new AbortController();
  done.abort(new Error("already"));
  await assert.rejects(clock.sleep(0, done.signal), { message: "already" });

  const clear = t.mock.method(globalThis, "clearImmediate");
  const ac = new AbortController();
  const p = clock.sleep(0, ac.signal);
  ac.abort();
  await assert.rejects(p, { name: "AbortError" });
  assert.equal(clear.mock.callCount(), 1);
});
