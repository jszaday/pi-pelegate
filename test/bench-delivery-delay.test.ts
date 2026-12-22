// Negative control of the delivery-latency bench scenario (#388): an added delay is flagged by the
// verdict rule the bench runner uses. test/support/bench-delivery.ts says why it has its own file.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeliveryFigures } from "../scripts/bench/delivery-world.ts";
import { compareLatency } from "../scripts/bench/verdict.ts";
import { measureDirectly } from "./support/bench-delivery.ts";

test("negative control: a delay added to the launch and delivery paths is flagged", async (t) => {
  const base = await measureDirectly(t, { steps: ["lone"] });
  const head = await measureDirectly(t, { steps: ["lone"], addedDelayMs: 500 });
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
