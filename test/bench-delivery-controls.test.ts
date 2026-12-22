// Negative controls of the delivery-latency bench scenario (#388): what it exists to catch is
// flagged by the verdict rules the bench runner uses. They drive the scenario's world in this
// process, not in bench children, so the production modules load once for all the runs
// (test/support/bench-delivery.ts says why the scenario's checks are in several files).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  type DeliveryFigures,
  deliveryParams,
  type DeliveryParams,
  measureDelivery,
} from "../scripts/bench/delivery-world.ts";
import { compare, compareLatency } from "../scripts/bench/verdict.ts";
import { repo } from "./support/bench-child.ts";
import { MERGED } from "./support/bench-delivery.ts";

/**
 * One round with no notice window, so a run is short, and a follower poll far shorter than the added
 * delay: where fs.watch reports no append (macOS, #329) a result is found at the next poll, and at
 * the shipped 1 s interval the wait for it could absorb the delay.
 */
async function measure(t: TestContext, params: Partial<DeliveryParams>): Promise<DeliveryFigures> {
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

test("negative control: a delay added to the launch and delivery paths is flagged", async (t) => {
  const base = await measure(t, { steps: ["lone"] });
  const head = await measure(t, { steps: ["lone"], addedDelayMs: 500 });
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

test("negative control: notices that are not merged are flagged by the message counts", async (t) => {
  const head = await measure(t, { steps: ["burst", "staggered"] });
  const counters = Object.fromEntries(
    Object.entries(head.messages).map(([step, n]) => [`messages.${step}`, n]),
  );
  assert.deepEqual(
    compare({ units: 1, counters: MERGED }, { units: 1, counters }).map((r) => [
      r.counter,
      r.verdict,
    ]),
    [
      ["messages.burst", "REGRESSION"],
      ["messages.staggered", "REGRESSION"],
    ],
    JSON.stringify(counters),
  );
});
