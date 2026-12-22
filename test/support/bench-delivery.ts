// Runs the delivery-latency scenario at smoke size (one round) for its smoke tests. Loading the
// production modules costs about 0.7 s of CPU and a run waits 1 to 3 s of real time, and the suite's
// 10 s limit holds for a whole file on Node 22.19, so each check has a file of its own:
// - in a bench child: test/bench-delivery.test.ts (the timed steps) and
//   test/bench-delivery-burst.test.ts (the message counts);
// - in the test's process (`measureDirectly`), so that two runs load the modules once: the negative
//   controls, test/bench-delivery-delay.test.ts and test/bench-delivery-unmerged.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  DELIVERY_ENV,
  type DeliveryFigures,
  deliveryParams,
  type DeliveryParams,
  measureDelivery,
} from "../../scripts/bench/delivery-world.ts";
import type { ScenarioRun } from "../../scripts/bench/verdict.ts";
import { repo, runBenchChild } from "./bench-child.ts";

/** The counters of one round of the burst and staggered steps while the notice window merges. */
export const MERGED = { "messages.burst": 1, "messages.staggered": 1 };

export async function runDelivery(params: Partial<DeliveryParams>): Promise<ScenarioRun> {
  const { result } = await runBenchChild("delivery-latency", {
    [DELIVERY_ENV]: JSON.stringify(params),
  });
  assert.equal(result.skipped, undefined, `delivery-latency skipped: ${result.skipped}`);
  return result as ScenarioRun;
}

/**
 * One round with no notice window, so a run is short, and a follower poll far shorter than the added
 * delay: where fs.watch reports no append (macOS, #329) a result is found at the next poll, and at
 * the shipped 1 s interval the wait for it could absorb the delay.
 */
export async function measureDirectly(
  t: TestContext,
  params: Partial<DeliveryParams>,
): Promise<DeliveryFigures> {
  const tmpDir = mkdtempSync(join(tmpdir(), "pelegate-bench-data-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const p = {
    ...deliveryParams(true),
    noticeCoalesceMs: 0,
    watchFallbackPollMs: 100,
    workMs: 120,
    ...params,
  };
  const out = await measureDelivery({ tree: repo, tmpDir }, p);
  assert.ok(!("skipped" in out), JSON.stringify(out));
  return out;
}
