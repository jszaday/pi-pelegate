import assert from "node:assert/strict";
import test from "node:test";
import { FakeClock } from "../../../test/support/fake-clock.ts";
import { CapturingTrace } from "../../../test/support/service-harness.ts";
import { hcError } from "../../backend/hc-rpc.ts";
import type { TraceSpan } from "../../ports/trace.ts";
import { fail, ok } from "./outcome.ts";
import { NO_TRACE, traced } from "./trace.ts";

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
  const clock = new FakeClock(100);
  return { clock, trace: new CapturingTrace(() => clock.now()) };
}

test("traced: one span named by source and operation, with the ids that fn adds and no label", async () => {
  const w = world();
  const value = await traced(
    w,
    "delegation",
    "delegate",
    async (span) => {
      w.clock.advance(25);
      span.add({ run: "r1" });
      return 7;
    },
    { label: "secret-label" },
  );
  assert.equal(value, 7);
  const [span] = w.trace.spans;
  assert.equal(w.trace.spans.length, 1);
  assert.equal(span!.op, "delegation.delegate");
  assert.deepEqual(span!.facts, { run: "r1" });
  assert.deepEqual([span!.startedAt, span!.endedAt, span!.outcome], [100, 125, "ok"]);
  assert.deepEqual(span!.calls, ["add", "end"]);
  assert.ok(!JSON.stringify(w.trace.spans).includes("secret-label"));
});

test("traced: a pair that is not listed fails the typecheck", async () => {
  const w = world();
  // @ts-expect-error `stop` is an operation of other sources.
  await traced(w, "peers", "stop", () => 1);
  // @ts-expect-error No such source.
  await traced(w, "peer", "list", () => 1);
  // Negative control: a listed pair with a hyphen typechecks.
  await traced(w, "retention", "journal-sweep", () => 1);
});

test("traced: overlapping calls of one operation keep their spans apart", async () => {
  const w = world();
  let finish!: (value: number) => void;
  const a = traced(w, "peers", "list", () => new Promise<number>((r) => (finish = r)));
  w.clock.advance(5);
  await traced(w, "peers", "list", () => fail("io", "m", "a"));
  w.clock.advance(5);
  finish(1);
  await a;
  assert.deepEqual(
    w.trace.spans.map((s) => [s.startedAt, s.endedAt, s.outcome]),
    [
      [100, 110, "ok"],
      [105, 105, "error"],
    ],
  );
});

test("traced: a returned ok:false outcome counts as error, aborted code as aborted", async () => {
  const w = world();
  const r = await traced(w, "peers", "list", () => fail("not_found", "m", "a"));
  assert.equal(r.ok, false);
  await traced(w, "peers", "list", () => fail("aborted", "m", "a"));
  // Negative control: an ok outcome is not an error.
  await traced(w, "peers", "list", () => ok(1));
  assert.deepEqual(
    w.trace.spans.map((s) => [s.outcome, s.code]),
    [
      ["error", "not_found"],
      ["aborted", "aborted"],
      ["ok", undefined],
    ],
  );
});

test("traced: a throw is re-thrown and leaves its code only, never its message", async () => {
  const w = world();
  const hostile = new Error("secret");
  for (const key of ["name", "kind", "code"])
    Object.defineProperty(hostile, key, {
      get() {
        throw new Error("secret getter");
      },
    });
  const cases: [error: unknown, outcome: string, code: string | undefined][] = [
    [new Error("secret"), "error", undefined],
    [Object.assign(new Error("secret"), { code: "ENOENT" }), "error", "ENOENT"],
    [Object.assign(new Error("secret"), { code: 7 }), "error", undefined],
    // `kind` counts only on an HcError.
    [Object.assign(new Error("secret"), { kind: "secret" }), "error", undefined],
    [hcError("timeout", "secret"), "error", "timeout"],
    [hcError("aborted", "secret"), "aborted", "aborted"],
    [new DOMException("secret", "AbortError"), "aborted", undefined],
    ["secret", "error", undefined],
    [undefined, "error", undefined],
    [hostile, "error", undefined],
  ];
  for (const [error, outcome, code] of cases) {
    const thrown = await traced(w, "status", "refresh", () => {
      throw error;
    }).then(
      () => assert.fail("must throw"),
      (e: unknown) => e,
    );
    assert.equal(thrown, error);
    const span = w.trace.spans.at(-1)!;
    assert.deepEqual([span.outcome, span.code], [outcome, code]);
  }
  assert.ok(!JSON.stringify(w.trace.spans).includes("secret"));
});

test("traced: a throwing sink never breaks the operation or fn's own reports", async () => {
  const boom = (): never => {
    throw new Error("sink down");
  };
  const report = (span: TraceSpan) => {
    span.add({ run: "r1" });
    span.sent(1);
    span.answered();
    return 5;
  };
  for (const trace of [
    { start: boom },
    { start: () => ({ add: boom, sent: boom, answered: boom, end: boom }) },
  ]) {
    assert.equal(await traced({ trace }, "peers", "list", report), 5);
    await assert.rejects(
      traced({ trace }, "peers", "list", () => {
        throw new Error("own");
      }),
      /own/,
    );
  }
});

test("NO_TRACE hands out one constant span, to fn too", async () => {
  const span = NO_TRACE.start("peers.list");
  assert.equal(NO_TRACE.start("hc.hello"), span);
  assert.ok(Object.isFrozen(span));
  await traced({ trace: NO_TRACE }, "peers", "list", (s) => assert.equal(s, span));
});
