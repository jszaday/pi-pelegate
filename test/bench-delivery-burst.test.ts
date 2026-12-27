// The message counts of the delivery-latency bench scenario (#388) at the shipped notice window;
// test/support/bench-delivery.ts says why the scenario's checks are in several files.
//
// The steps run on a fake clock (#446): the staggered results are 120 ms apart and must share one
// 500 ms window, which on the real clock a busy machine could stretch past the window.
import assert from "node:assert/strict";
import { test } from "node:test";
import { measureDirectly, MERGED, runDelivery } from "./support/bench-delivery.ts";

test("delivery-latency: results within one notice window cost the owner one message", async () => {
  const run = await runDelivery({
    steps: ["burst", "staggered"],
    fakeClock: true,
    watchFallbackPollMs: 50,
  });
  assert.equal(run.units, 1);
  assert.deepEqual(run.counters, MERGED);
});

// Negative control: the fake clock does not make the count a constant. A window shorter than the
// 120 ms between results (and so shorter than the two gaps together) cannot merge them.
test("negative control: results farther apart than the notice window arrive one by one", async (t) => {
  const head = await measureDirectly(t, {
    steps: ["staggered"],
    fakeClock: true,
    noticeCoalesceMs: 100,
    watchFallbackPollMs: 50,
  });
  assert.equal(head.messages.staggered, 3, JSON.stringify(head.messages));
});
