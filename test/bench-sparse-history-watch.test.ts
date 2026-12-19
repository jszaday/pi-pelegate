// Smoke checks of the journal-sparse-watch bench scenario (#275), in a file of its own because its
// children wait on real time (test/support/bench-sparse.ts says why the checks are split): every
// write discovered with a latency in shadow mode, and a write not discovered within timeoutMs
// counted as missed once and never also as found.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSparse, TOTAL_COUNTER } from "./support/bench-sparse.ts";

test("journal-sparse-watch: one discovery per write, and a write not found in time missed once", async () => {
  const [watch, hurried] = await Promise.all([
    runSparse("journal-sparse-watch", { mode: "shadow" }),
    // A state write is shown only after the status reload's coalescing window (50 ms), whose
    // timer starts after this 1 ms timeout's, so every state write is missed, whatever the load,
    // provided no reload timer is already armed when it is written: the previous record's
    // follow-up must be over (watchFollowUpMs, #326).
    // Three writes: state, record, state, so the second state write's display would also find the
    // first if a missed write were still waited for.
    runSparse("journal-sparse-watch", { mode: "scan", timeoutMs: 1, samples: 3 }),
  ]);
  assert.equal(watch.units, watch.info.latencyMs.state.n + watch.info.latencyMs.record.n);
  assert.deepEqual(watch.info.missed, { state: 0, record: 0 });
  assert.ok((watch.counters.metaOps ?? 0) > 0);
  assert.ok(watch.info.shadow?.matched !== undefined, "shadow mode builds a shadow");
  for (const name of Object.keys(watch.counters))
    assert.doesNotMatch(name, TOTAL_COUNTER, `${name} is a total, not work per unit`);
  assert.equal(hurried.info.missed.state, 2, JSON.stringify(hurried.info));
  assert.equal(hurried.info.latencyMs.state.n, 0, JSON.stringify(hurried.info.latencyMs));
});
