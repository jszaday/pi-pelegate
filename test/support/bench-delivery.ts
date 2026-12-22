// Runs the delivery-latency scenario at smoke size (one round) for its smoke tests. A child costs
// about 0.7 s of CPU and waits 2 to 3 s of real time, and the suite's 10 s limit holds for a whole
// file, so each file runs one child: test/bench-delivery.test.ts (the timed steps) and
// test/bench-delivery-burst.test.ts (the message counts). test/bench-delivery-controls.test.ts (the
// negative controls) runs the world in its own process instead.
import assert from "node:assert/strict";
import { DELIVERY_ENV, type DeliveryParams } from "../../scripts/bench/delivery-world.ts";
import type { ScenarioRun } from "../../scripts/bench/verdict.ts";
import { runBenchChild } from "./bench-child.ts";

/** The counters of one round of the burst and staggered steps while the notice window merges. */
export const MERGED = { "messages.burst": 1, "messages.staggered": 1 };

export async function runDelivery(params: Partial<DeliveryParams>): Promise<ScenarioRun> {
  const { result } = await runBenchChild("delivery-latency", {
    [DELIVERY_ENV]: JSON.stringify(params),
  });
  assert.equal(result.skipped, undefined, `delivery-latency skipped: ${result.skipped}`);
  return result as ScenarioRun;
}
