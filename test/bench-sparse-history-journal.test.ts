// Smoke checks of the journal-sparse-poll bench scenario's journal checks (#281), in a file of their
// own (test/support/bench-sparse.ts says why the checks are split): the poll window is a whole
// multiple of journal.reconcileMs or the run is refused; every write is found within the settle, an
// older build's included; and an agent writing without a journal raises the owner's older-build
// alert once, without changing how it discovers. Until #320 this file also held that an owner
// reading notices did less file-system work per tick than a scan-mode owner on the same tree; scan
// mode is gone from this tree, so that comparison is now one between trees (a base before #320
// against this head, with scripts/bench/run.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSparse } from "./support/bench-sparse.ts";

/** One of the two active agents writes through an older build, from the warm-up's start. */
const OLDER = { unannounced: 1, active: 2 };

type Run = Awaited<ReturnType<typeof runSparse>> & {
  info: { alerts?: Record<string, number>; problems: string[] };
};

test("journal-sparse-poll: every write found, an older build alerted once", async () => {
  const [journal, older] = (await Promise.all([
    runSparse("journal-sparse-poll", {}),
    runSparse("journal-sparse-poll", OLDER),
  ])) as Run[];

  for (const r of [journal, older])
    assert.deepEqual(r.info.missed, { state: 0, record: 0 }, "every write found within the settle");
  assert.deepEqual(
    { unannounced: journal.info.alerts?.unannounced, alerts: journal.info.alerts?.alerts },
    { unannounced: 0, alerts: 0 },
  );
  // An older build's writes are found by the reconcile scan and alerted once; nothing else changes.
  assert.equal(older.info.alerts?.alerts, 1, JSON.stringify(older.info.alerts));
  assert.ok((older.info.alerts?.unannounced ?? 0) > 0);
  assert.equal(
    older.info.problems.filter((l) => l.startsWith("alert:")).length,
    1,
    JSON.stringify(older.info.problems),
  );
});

test("journal-sparse-poll refuses a window that is not a whole multiple of journal.reconcileMs", async () => {
  await assert.rejects(
    runSparse("journal-sparse-poll", { windowMs: 6_000 }),
    /whole multiple of journal\.reconcileMs/,
  );
});
