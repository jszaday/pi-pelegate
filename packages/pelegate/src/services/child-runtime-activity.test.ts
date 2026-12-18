// Child-runtime tests, split from child-runtime.test.ts to keep each file well under the per-file timeout (#296).
import assert from "node:assert/strict";
import test from "node:test";
import { inactivity } from "../core/health.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import type { ChildSession } from "../ports/runtime.ts";
import { fixture, ready } from "../../test/support/child-runtime-fixture.ts";

// ---- activity refresh (#171) ------------------------------------------------------------------

/** Advances the fake clock one pulse at a time and returns how many pulses changed the state file. */
function pulseWrites(fx: Awaited<ReturnType<typeof fixture>>, durationMs: number): number {
  const pulse = fx.rt.effectiveSettings().ui.presentationMinIntervalMs;
  let writes = 0;
  for (let at = 0; at < durationMs; at += pulse) {
    const before = fx.state().updatedAt;
    fx.w.clock.advance(pulse);
    if (fx.state().updatedAt !== before) writes += 1;
  }
  return writes;
}

test("activity refresh: a working child with nothing else changing writes once per refresh interval", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  const { inactivityMs: inact, activityRefreshDivisor } = fx.rt.effectiveSettings().health;
  const activityRefreshMs = Math.floor(inact / activityRefreshDivisor);
  const pulse = fx.rt.effectiveSettings().ui.presentationMinIntervalMs;
  await fx.w.clock.advanceAsync(pulse); // accepted -> running is written at once
  assert.equal(fx.state().lifecycle, "running");
  const hour = 3_600_000;
  const writes = pulseWrites(fx, hour);
  assert.equal(writes, hour / activityRefreshMs, "one write per interval, not one per pulse");
  assert.ok(fx.w.clock.now() - fx.state().lastActivityAt! < activityRefreshMs);
});

test("activity refresh: any other change is written at once, inside the interval", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  const pulse = fx.rt.effectiveSettings().ui.presentationMinIntervalMs;
  await fx.w.clock.advanceAsync(pulse);
  await fx.w.clock.advanceAsync(pulse);
  const stamp = fx.state().updatedAt;
  fx.session.usage = { tokens: 50, contextWindow: 100, percent: 50 };
  await fx.w.clock.advanceAsync(pulse);
  assert.equal(fx.state().contextPercent, 50);
  assert.notEqual(fx.state().updatedAt, stamp);
  // Negative control: with nothing changed the next pulse, still inside the interval, writes nothing.
  const after = fx.state().updatedAt;
  await fx.w.clock.advanceAsync(pulse);
  assert.equal(fx.state().updatedAt, after);
});

test("activity refresh: stop writes the newest activity time", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  const pulse = fx.rt.effectiveSettings().ui.presentationMinIntervalMs;
  await fx.w.clock.advanceAsync(pulse);
  await fx.w.clock.advanceAsync(pulse);
  assert.ok(fx.state().lastActivityAt! < fx.w.clock.now(), "the pulse skipped this tick");
  await fx.rt.stop();
  assert.equal(fx.state().lastActivityAt, fx.w.clock.now());
});

test("activity refresh: the interval scales with inactivityMs", async (t) => {
  const fx = await fixture(t, {
    settings: settingsWith({ health: { inactivityMs: 100_000, activityRefreshDivisor: 10 } }),
  });
  ready(fx.startup);
  fx.session.idle = false;
  const pulse = fx.rt.effectiveSettings().ui.presentationMinIntervalMs;
  await fx.w.clock.advanceAsync(pulse);
  const before = fx.state().lastActivityAt!;
  await fx.w.clock.advanceAsync(10_000 - pulse);
  assert.equal(fx.state().lastActivityAt, before, "not yet due");
  await fx.w.clock.advanceAsync(pulse);
  assert.ok(
    fx.state().lastActivityAt! > before,
    "refreshed at a tenth of inactivityMs, not the default 60 s",
  );
});

test("activity refresh: the inactivity alert fires for an idle child and never for a working one", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  const { inactivityMs } = fx.rt.effectiveSettings().health;
  const pulse = fx.rt.effectiveSettings().ui.presentationMinIntervalMs;
  const facts = () => ({
    liveness: "live" as const,
    presentation: "working" as const,
    activeRequestId: fx.state().activeRequestId,
    lastActivityAt: fx.state().lastActivityAt,
    interruptPending: false,
    resultPending: false,
  });
  for (let at = 0; at < 2 * inactivityMs; at += pulse) {
    await fx.w.clock.advanceAsync(pulse);
    assert.equal(inactivity(facts(), fx.w.clock.now(), { inactivityMs }).stale, false, `at ${at}`);
  }
  // Negative control: the session goes quiet (no more pulses touch the state), and the alert fires
  // within inactivityMs of the last true activity, at most one refresh interval early.
  fx.session.idle = true;
  const quietSince = fx.w.clock.now();
  let firedAfter: number | undefined;
  for (let at = 0; at <= 2 * inactivityMs && firedAfter === undefined; at += pulse) {
    await fx.w.clock.advanceAsync(pulse);
    if (inactivity(facts(), fx.w.clock.now(), { inactivityMs }).stale)
      firedAfter = fx.w.clock.now() - quietSince;
  }
  assert.ok(firedAfter !== undefined, "the alert fires for a quiet child");
  const { inactivityMs: inact, activityRefreshDivisor } = fx.rt.effectiveSettings().health;
  const activityRefreshMs = Math.floor(inact / activityRefreshDivisor);
  assert.ok(firedAfter! >= inactivityMs - activityRefreshMs, "never earlier than the bound");
  assert.ok(firedAfter! <= inactivityMs, "not later than the threshold");
});

test("P5: model, thinking and context percent are written on settle and while working, and only on change", async (t) => {
  const fx = await fixture(t);
  fx.session.modelInfo = { id: "anthropic/sonnet", thinking: "high" };
  fx.session.usage = { tokens: 10, contextWindow: 100, percent: 12.4 };
  ready(fx.startup);
  fx.session.idle = false;
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().ui.presentationMinIntervalMs);
  assert.equal(fx.state().model, "anthropic/sonnet");
  assert.equal(fx.state().thinking, "high");
  assert.equal(fx.state().contextPercent, 12);
  fx.session.usage = { tokens: 50, contextWindow: 100, percent: 50 };
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().ui.presentationMinIntervalMs);
  assert.equal(fx.state().contextPercent, 50);
  fx.session.usage = { tokens: 60, contextWindow: 100, percent: 61.5 };
  await fx.settle({ aborted: false, finalText: "done" });
  assert.equal(fx.state().contextPercent, 62, "also written at the settle");
  const stamp = fx.state().updatedAt;
  await fx.w.clock.advanceAsync(5 * fx.rt.effectiveSettings().ui.presentationMinIntervalMs);
  assert.equal(fx.state().updatedAt, stamp, "an idle child with unchanged metadata writes nothing");
});

test("usage: the session's cumulative usage is published on the pulse and the settle, only on change", async (t) => {
  const fx = await fixture(t);
  let usage = { input: 5, output: 7, cacheRead: 0, cacheWrite: 0, cost: 0.01 };
  (fx.session as ChildSession).sessionUsage = () => ({ ...usage });
  ready(fx.startup);
  fx.session.idle = false;
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().ui.presentationMinIntervalMs);
  assert.deepEqual(fx.state().usage, usage);
  usage = { input: 9, output: 20, cacheRead: 3, cacheWrite: 1, cost: 0.02 };
  await fx.settle({ aborted: false, finalText: "done" });
  assert.deepEqual(fx.state().usage, usage, "also written at the settle");
  const stamp = fx.state().updatedAt;
  await fx.w.clock.advanceAsync(5 * fx.rt.effectiveSettings().ui.presentationMinIntervalMs);
  assert.equal(fx.state().updatedAt, stamp, "an equal usage (a fresh object) writes nothing");
  // Negative control: a change while idle is written on the next pulse.
  usage = { ...usage, output: 21 };
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().ui.presentationMinIntervalMs);
  assert.equal(fx.state().usage?.output, 21);
});

test("usage: a session without usage publishes none", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  await fx.settle({ aborted: false, finalText: "done" });
  assert.equal(fx.state().usage, undefined);
});
