import assert from "node:assert/strict";
import test from "node:test";
import { FakeClock } from "../../../test/support/fake-clock.ts";
import { CapturingLogger } from "../../../test/support/service-harness.ts";
import { LifecycleGuard } from "./lifecycle-guard.ts";

function make() {
  const clock = new FakeClock();
  const logger = new CapturingLogger();
  return { clock, logger, guard: new LifecycleGuard("delegation", clock, logger) };
}

test("callback runs while live, and is a no-op after dispose", () => {
  const { guard } = make();
  const seen: number[] = [];
  const cb = guard.callback((n: number) => seen.push(n));
  cb(1);
  guard.dispose();
  cb(2);
  assert.deepEqual(seen, [1]);
});

test("callback logs sync throws and async rejections instead of escaping", async () => {
  const { guard, logger } = make();
  guard.callback(() => {
    throw new Error("sync bad");
  })();
  guard.callback(async () => {
    throw new Error("async bad");
  })();
  await new Promise((r) => setImmediate(r));
  const errors = logger.at("error");
  assert.equal(errors.length, 2);
  assert.match(errors[0]!.message, /^delegation: /);
  assert.deepEqual(
    errors.map((e) => e.fields?.error),
    ["sync bad", "async bad"],
  );
});

test("timers fire through the clock, are guarded, and are cancelled on dispose", () => {
  const { guard, clock, logger } = make();
  const fired: string[] = [];
  guard.setTimeout(() => fired.push("t"), 10);
  guard.setInterval(() => fired.push("i"), 5);
  guard.setTimeout(() => {
    throw new Error("late");
  }, 20);
  clock.advance(10);
  assert.deepEqual(fired, ["i", "t", "i"]);
  guard.dispose();
  assert.equal(clock.pending, 0, "every timer cancelled");
  clock.advance(100);
  assert.deepEqual(fired, ["i", "t", "i"]);
  assert.equal(logger.at("error").length, 0, "cancelled timer never ran");
  // Negative control: without the guard the throwing timer escapes.
  assert.throws(() => {
    clock.setTimeout(() => {
      throw new Error("raw");
    }, 1);
    clock.advance(1);
  }, /raw/);
});

test("timers started after dispose never run; a fired one-shot is released", () => {
  const { guard, clock } = make();
  guard.setTimeout(() => {}, 1);
  clock.advance(1);
  guard.dispose();
  const h = guard.setTimeout(() => assert.fail("ran"), 1);
  guard.setInterval(() => assert.fail("ran"), 1);
  h.cancel();
  clock.advance(10);
  assert.equal(clock.pending, 0);
});

test("signal aborts on dispose; own() runs in reverse, survives throws; dispose is idempotent", () => {
  const { guard, logger } = make();
  const order: string[] = [];
  assert.equal(guard.signal.aborted, false);
  guard.own(() => order.push("a"));
  guard.own(() => {
    throw new Error("unsub bad");
  });
  guard.own(() => order.push("c"));
  guard.dispose();
  guard.dispose();
  assert.equal(guard.disposed, true);
  assert.equal(guard.signal.aborted, true);
  assert.deepEqual(order, ["c", "a"]);
  assert.equal(logger.at("error").length, 1);
  guard.own(() => order.push("late"));
  assert.deepEqual(order, ["c", "a", "late"], "own() after dispose runs at once");
});

test("dispose never throws even when the logger does", () => {
  const clock = new FakeClock();
  const logger = new CapturingLogger();
  logger.error = () => {
    throw new Error("logger down");
  };
  const guard = new LifecycleGuard("x", clock, logger);
  guard.own(() => {
    throw new Error("bad");
  });
  assert.doesNotThrow(() => guard.dispose());
});
