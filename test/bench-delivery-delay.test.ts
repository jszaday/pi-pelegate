// Negative control of the delivery-latency bench scenario (#388): an added delay is flagged by the
// verdict rule the bench runner uses. test/support/bench-delivery.ts says why it has its own file.
//
// The run is on a fake clock (#449): the verdict rule compares one sample per side, so on the real
// clock a base sample inflated by load past the added 500 ms hid the regression. In fake time the
// base has no load and the delay is exactly the 500 ms added.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeliveryFigures } from "../scripts/bench/delivery-world.ts";
import { compareLatency } from "../scripts/bench/verdict.ts";
import { measureDirectly } from "./support/bench-delivery.ts";

test("negative control: a delay added to the launch and delivery paths is flagged", async (t) => {
  const base = await measureDirectly(t, { steps: ["lone"], fakeClock: true });
  const head = await measureDirectly(t, { steps: ["lone"], addedDelayMs: 500, fakeClock: true });
  const run = (f: DeliveryFigures) => ({ units: 1, counters: {}, latencyMs: f.latencyMs });
  assert.deepEqual(
    compareLatency(run(base), run(head)).map((r) => [r.step, r.verdict]),
    [
      ["delegate", "REGRESSION"],
      ["lone", "REGRESSION"],
    ],
    JSON.stringify([base.latencyMs, head.latencyMs]),
  );
});
