// The journal-sparse-watch bench scenario (#275) counts a write not discovered within timeoutMs as
// missed once, and never also as found. test/support/bench-sparse.ts says why this has its own file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSparse } from "./support/bench-sparse.ts";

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
