// The timed steps of the delivery-latency bench scenario (#388); test/support/bench-delivery.ts
// says why the scenario's checks are in several files.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runDelivery } from "./support/bench-delivery.ts";

test("delivery-latency times every delegation and result, and a working sibling's window", async () => {
  // A window of its own, so the check is of what the scenario sees, not of the shipped default, and
  // a short follower poll, which finds the results where fs.watch reports no append (macOS, #329).
  const noticeCoalesceMs = 300;
  const run = await runDelivery({
    steps: ["lone", "sibling"],
    noticeCoalesceMs,
    watchFallbackPollMs: 100,
  });
  const latencyMs = run.latencyMs!;
  assert.deepEqual(run.counters, { "messages.lone": 1, "messages.sibling": 2 });
  assert.deepEqual(
    Object.fromEntries(Object.entries(latencyMs).map(([step, samples]) => [step, samples.length])),
    { delegate: 2, lone: 1, "delegate-sibling": 1, sibling: 1, last: 1 },
  );
  for (const ms of Object.values(latencyMs).flat()) assert.ok(ms > 0, JSON.stringify(latencyMs));
  // Timers may fire up to 1 ms early against performance.now().
  assert.ok(latencyMs.sibling![0]! >= noticeCoalesceMs - 1, JSON.stringify(latencyMs));
});
