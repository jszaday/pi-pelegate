// The journal-sparse-watch bench scenario (#275) on a stalled event loop: a missed write stays missed
// (#326). test/support/bench-sparse.ts says why this has its own file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSparse } from "./support/bench-sparse.ts";

// #326: a state write made while a reload timer an earlier write armed is still pending is shown
// by that timer, and a loop stalled past it runs the timer before the write's own 1 ms timeout, so
// the write was counted as found. A 300 ms reload window and a longer stall (400 ms) after each
// state write force that on any platform, as a reload pending at the write is due before the stall
// ends: the record's processed mark arms a reload about 500 ms after the record is discovered, and
// the old fixed wait (the larger window plus 100 ms) ended at 600 ms with that reload still pending.
// The follow-up wait ends on the reload, so the state writes are missed.
test("journal-sparse-watch: a write is never made into a status reload an earlier write armed", async () => {
  const forced = await runSparse("journal-sparse-watch", {
    timeoutMs: 1,
    samples: 3,
    statusReloadMs: 300,
    stallMs: 400,
  });
  assert.equal(forced.info.missed.state, 2, JSON.stringify(forced.info));
  assert.equal(forced.info.latencyMs.state.n, 0, JSON.stringify(forced.info.latencyMs));
});
