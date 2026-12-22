// The message counts of the delivery-latency bench scenario (#388) at the shipped notice window;
// test/support/bench-delivery.ts says why the scenario's checks are in several files.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MERGED, runDelivery } from "./support/bench-delivery.ts";

test("delivery-latency: results within one notice window cost the owner one message", async () => {
  const run = await runDelivery({ steps: ["burst", "staggered"] });
  assert.equal(run.units, 1);
  assert.deepEqual(run.counters, MERGED);
});
