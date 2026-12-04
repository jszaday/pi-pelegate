import assert from "node:assert/strict";
import test from "node:test";
import { FakeClock } from "../../../test/support/fake-clock.ts";
import { CapturingTrace } from "../../../test/support/service-harness.ts";
import { fail, ok } from "./outcome.ts";
import { traced } from "./trace.ts";

test("ok and fail build outcomes; fail omits an absent detail", () => {
  assert.deepEqual(ok(3), { ok: true, value: 3 });
  assert.deepEqual(fail("capacity", "full", "stop one"), {
    ok: false,
    error: { code: "capacity", message: "full", action: "stop one" },
  });
  assert.deepEqual(fail("io", "m", "a", { n: 1 }).error.detail, { n: 1 });
  assert.ok(!("detail" in fail("io", "m", "a").error));
});

function world() {
  return { clock: new FakeClock(100), trace: new CapturingTrace() };
}

test("traced: start and end events with ok outcome and clock duration", async () => {
  const w = world();
  const value = await traced(
    w,
    "svc",
    "op",
    async () => {
      w.clock.advance(25);
      return 7;
    },
    { label: "w", fields: { a: 1 } },
  );
  assert.equal(value, 7);
  assert.deepEqual(w.trace.events, [
    { at: 100, source: "svc", op: "op", label: "w", phase: "start", fields: { a: 1 } },
    {
      at: 125,
      source: "svc",
      op: "op",
      label: "w",
      phase: "end",
      outcome: "ok",
      durationMs: 25,
      fields: { a: 1 },
    },
  ]);
});

test("traced: a returned ok:false outcome counts as error, aborted code as aborted", async () => {
  const w = world();
  const r = await traced(w, "s", "o", () => fail("not_found", "m", "a"));
  assert.equal(r.ok, false);
  assert.equal(w.trace.events[1]!.outcome, "error");
  assert.deepEqual(w.trace.events[1]!.fields, { code: "not_found" });
  await traced(w, "s", "o", () => fail("aborted", "m", "a"));
  assert.equal(w.trace.events[3]!.outcome, "aborted");
  // Negative control: an ok outcome is not an error.
  await traced(w, "s", "o", () => ok(1));
  assert.equal(w.trace.events[5]!.outcome, "ok");
});

test("traced: throws are re-thrown and traced as error or aborted", async () => {
  const w = world();
  await assert.rejects(
    traced(w, "s", "o", () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(w.trace.events[1]!.outcome, "error");
  assert.deepEqual(w.trace.events[1]!.fields, { error: "boom" });
  const abort = new DOMException("x", "AbortError");
  await assert.rejects(
    traced(w, "s", "o", () => {
      throw abort;
    }),
  );
  assert.equal(w.trace.events[3]!.outcome, "aborted");
});

test("traced: a throwing sink never breaks the operation", async () => {
  const clock = new FakeClock();
  const trace = {
    emit() {
      throw new Error("sink down");
    },
  };
  assert.equal(await traced({ clock, trace }, "s", "o", () => 5), 5);
});
