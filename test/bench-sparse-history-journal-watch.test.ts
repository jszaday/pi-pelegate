// Smoke check of the journal-sparse-watch bench scenario in `journal` mode (#281), split from
// test/bench-sparse-history-journal.test.ts so each file stays well inside the per-file timeout
// (test/support/bench-sparse.ts says why the checks are split): every write is found at the
// follower's poll, with its follow-up covering that poll, and no shadow runs beside the journal path.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSparse } from "./support/bench-sparse.ts";

type Run = Awaited<ReturnType<typeof runSparse>>;

test("journal-sparse-watch in journal mode: every write found at the follower's poll, with a latency", async () => {
  const watch = (await runSparse("journal-sparse-watch", { mode: "journal", samples: 1 })) as Run;
  assert.deepEqual(watch.info.missed, { state: 0, record: 0 });
  assert.equal(watch.units, watch.info.latencyMs.state.n + watch.info.latencyMs.record.n);
  assert.equal(watch.info.shadow, undefined, "no shadow beside the journal path");
});
