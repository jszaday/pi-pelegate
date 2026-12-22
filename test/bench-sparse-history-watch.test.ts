// The smoke check of the journal-sparse-watch bench scenario (#275): every write discovered with a
// latency, at the follower's poll or its early wake (#310), with its follow-up covering that poll.
// The scenario runs in this tree's own mode, journal, the only one since #320. The checks of what it
// counts as missed are in test/bench-sparse-history-missed.test.ts and
// test/bench-sparse-history-stall.test.ts: test/support/bench-sparse.ts says why each has its own file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSparse, TOTAL_COUNTER } from "./support/bench-sparse.ts";

test("journal-sparse-watch: one discovery per write", async () => {
  const watch = await runSparse("journal-sparse-watch", {});
  assert.equal(watch.units, watch.info.latencyMs.state.n + watch.info.latencyMs.record.n);
  assert.deepEqual(watch.info.missed, { state: 0, record: 0 });
  assert.ok((watch.counters.metaOps ?? 0) > 0);
  for (const name of Object.keys(watch.counters))
    assert.doesNotMatch(name, TOTAL_COUNTER, `${name} is a total, not work per unit`);
});
