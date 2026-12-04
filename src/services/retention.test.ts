import assert from "node:assert/strict";
import test from "node:test";
import { serviceWorld } from "../../test/support/service-harness.ts";
import { settle } from "../../test/support/status-world.ts";
import type { GcReport } from "../ports/services.ts";
import { RetentionLifecycle } from "./retention.ts";

const empty = (patch: Partial<GcReport> = {}): GcReport => ({
  removedMailboxes: 0,
  removedEvidence: 0,
  reclaimedOrphans: [],
  issues: [],
  ...patch,
});

function setup(t: test.TestContext, impl: (signal?: AbortSignal) => Promise<GcReport>) {
  const w = serviceWorld();
  t.after(w.cleanup);
  const calls: (AbortSignal | undefined)[] = [];
  const make = () =>
    new RetentionLifecycle({
      ...w.deps,
      notifier: w.notifier,
      recovery: {
        collectGarbage: (signal) => {
          calls.push(signal);
          return impl(signal);
        },
      },
    });
  const retention = make();
  t.after(() => retention.stop());
  return { w, calls, retention, make };
}

test("retention: sweeps once soon after start, then every gcIntervalMs", async (t) => {
  const { w, calls, retention } = setup(t, async () => empty());
  await retention.start();
  await w.clock.advanceAsync(0);
  await settle();
  assert.equal(calls.length, 1);
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs);
  assert.equal(calls.length, 2);
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs);
  assert.equal(calls.length, 3);
  assert.ok(w.trace.events.some((e) => e.source === "retention" && e.phase === "end"));
});

test("retention: start is idempotent (one timer set, not two)", async (t) => {
  const { w, calls, retention } = setup(t, async () => empty());
  await retention.start();
  await retention.start();
  await w.clock.advanceAsync(0);
  await settle();
  assert.equal(calls.length, 1);
});

test("retention: a sweep still running makes the next tick a no-op (single flight)", async (t) => {
  let release!: () => void;
  const { w, calls, retention } = setup(
    t,
    () => new Promise<GcReport>((resolve) => (release = () => resolve(empty()))),
  );
  await retention.start();
  await w.clock.advanceAsync(0);
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs * 3);
  assert.equal(calls.length, 1, "no overlapping sweeps");
  release();
  await settle();
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs);
  assert.equal(calls.length, 2);
});

test("retention: issues reach the owner as warnings; a clean sweep says nothing", async (t) => {
  let report = empty({ issues: ["Mailbox /x is a symbolic link; delete the link by hand"] });
  const { w, retention } = setup(t, async () => report);
  await retention.start();
  await w.clock.advanceAsync(0);
  await settle();
  assert.deepEqual(w.notifier.alerts, [
    { text: "Mailbox /x is a symbolic link; delete the link by hand", level: "warning" },
  ]);
  report = empty();
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs);
  assert.equal(w.notifier.alerts.length, 1);
});

test("retention: a failing sweep is logged and retried at the next interval", async (t) => {
  let fail = true;
  const { w, calls, retention } = setup(t, async () => {
    if (fail) throw new Error("disk went away");
    return empty();
  });
  await retention.start();
  await w.clock.advanceAsync(0);
  await settle();
  assert.ok(w.logger.at("warn").some((l) => /sweep failed/.test(l.message)));
  fail = false;
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs);
  assert.equal(calls.length, 2);
  assert.equal(w.logger.at("error").length, 0);
});

test("retention (R1): stop cancels the timers; a sweep in flight at stop reports nothing; a fresh instance works", async (t) => {
  let release!: () => void;
  let first = true;
  const { w, calls, retention, make } = setup(t, () => {
    if (first) {
      first = false;
      return new Promise<GcReport>(
        (resolve) => (release = () => resolve(empty({ issues: ["late"] }))),
      );
    }
    return Promise.resolve(empty());
  });
  await retention.start();
  await w.clock.advanceAsync(0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.aborted, false);
  await retention.stop();
  assert.equal(calls[0]?.aborted, true, "the in-flight sweep is told to abort");
  assert.equal(w.clock.pending, 0);
  release();
  await settle();
  assert.deepEqual(w.notifier.alerts, [], "nothing reported after stop");
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs * 2);
  assert.equal(calls.length, 1);
  const again = make();
  t.after(() => again.stop());
  await again.start();
  await w.clock.advanceAsync(0);
  await settle();
  assert.equal(calls.length, 2);
  await retention.stop();
  await retention.stop();
});
