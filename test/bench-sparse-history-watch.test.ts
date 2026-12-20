// Smoke checks of the journal-sparse-watch bench scenario (#275), in a file of its own because its
// children wait on real time (test/support/bench-sparse.ts says why the checks are split): every
// write discovered with a latency, at the follower's poll or its early wake (#310), with its
// follow-up covering that poll, and a write not discovered within timeoutMs counted as missed once
// and never also as found. The scenario runs in this tree's own mode, journal, the only one since
// #320 (these checks ran in scan mode before it, and journal mode's in a file of their own).
//
// CPU and wall budget (#375): each bench child costs about 2 s of CPU at smoke size plus its real
// waits, against the suite's 10 s per-test timeout, so a test runs one child at a time, never two at
// once. Splitting does not lengthen a test: it waited for the slower child before and waits for its
// own now.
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

test("journal-sparse-watch: a write not found in time is missed once", async () => {
  // A state write is shown only after the follower reads its notice and the status reload's
  // coalescing window (50 ms) that read arms, both after this 1 ms timeout's timer, so every
  // state write is missed, whatever the load, provided no reload timer is already armed when it is
  // written: the previous record's follow-up must be over (world.followedUp, #326).
  // Three writes: state, record, state, so the second state write's display would also find the
  // first if a missed write were still waited for.
  const hurried = await runSparse("journal-sparse-watch", { timeoutMs: 1, samples: 3 });
  assert.equal(hurried.info.missed.state, 2, JSON.stringify(hurried.info));
  assert.equal(hurried.info.latencyMs.state.n, 0, JSON.stringify(hurried.info.latencyMs));
});

// #326: a state write made while a reload timer an earlier write armed is still pending is shown
// by that timer, and a loop stalled past it runs the timer before the write's own 1 ms timeout, so
// the write was counted as found. A 300 ms reload window and a 600 ms stall after each state write
// force that on any platform: the record's processed mark arms a reload about 500 ms after the
// record is discovered, and the old fixed wait (the larger window plus 100 ms) ended at 600 ms with
// that reload still pending (in journal mode too: with that wait put back, the second state write
// was found at about 600 ms, 3 runs of 3). The follow-up wait ends on the reload, so the state
// writes are missed.
test("journal-sparse-watch: a write is never made into a status reload an earlier write armed", async () => {
  const forced = await runSparse("journal-sparse-watch", {
    timeoutMs: 1,
    samples: 3,
    statusReloadMs: 300,
    stallMs: 600,
  });
  assert.equal(forced.info.missed.state, 2, JSON.stringify(forced.info));
  assert.equal(forced.info.latencyMs.state.n, 0, JSON.stringify(forced.info.latencyMs));
});
