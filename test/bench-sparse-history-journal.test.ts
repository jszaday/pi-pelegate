// Smoke checks of the journal-sparse-poll bench scenario's journal checks (#281), in a file of their
// own (test/support/bench-sparse.ts says why the checks are split): the poll window is a whole
// multiple of journal.reconcileMs or the run is refused; every write is found within the settle, an
// older build's included; and an agent writing without a journal raises the owner's older-build
// alert once, without changing how it discovers. Until #320 this file also held that an owner
// reading notices did less file-system work per tick than a scan-mode owner on the same tree; scan
// mode is gone from this tree, so that comparison is now one between trees (a base before #320
// against this head, with scripts/bench/run.ts).
//
// CPU budget (#375): each bench child costs about 2 s of CPU at smoke size (1.9 s for the journal run,
// 2.5 s for the older-build run; user plus sys, test process included). It loads the production
// modules and runs the scenario on a fake clock, so it waits on no real time. The suite's per-test
// timeout is 10 s of wall time, so a test runs at most one child at a time: two children at once
// (about 4 s of CPU) stretched one test to 6 s of wall time at load 10 to 20 and timed it out under
// more. Keep each test under about 2.5 s of CPU; a new check that needs another child gets its own
// test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSparse } from "./support/bench-sparse.ts";

/** One of the two active agents writes through an older build, from the warm-up's start. */
const OLDER = { unannounced: 1, active: 2 };

type Run = Awaited<ReturnType<typeof runSparse>> & {
  info: { alerts?: Record<string, number>; problems: string[] };
};

test("journal-sparse-poll: every write found, no older-build alert", async () => {
  const journal = (await runSparse("journal-sparse-poll", {})) as Run;

  assert.deepEqual(
    journal.info.missed,
    { state: 0, record: 0 },
    "every write found within the settle",
  );
  assert.deepEqual(
    { unannounced: journal.info.alerts?.unannounced, alerts: journal.info.alerts?.alerts },
    { unannounced: 0, alerts: 0 },
  );
});

test("journal-sparse-poll: an older build's writes are found and alerted once", async () => {
  const older = (await runSparse("journal-sparse-poll", OLDER)) as Run;

  assert.deepEqual(
    older.info.missed,
    { state: 0, record: 0 },
    "every write found within the settle",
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
