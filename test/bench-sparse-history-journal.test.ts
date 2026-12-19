// Smoke checks of the journal-sparse-* bench scenarios in `journal` mode (#281), in a file of their
// own (test/support/bench-sparse.ts says why the checks are split). They hold what the default gate
// (scripts/bench/journal-default-gate.ts) relies on: in journal mode the poll window is a whole
// multiple of journal.reconcileMs or the run is refused; every write is found within the settle, an
// older build's included; an owner reading notices does less file-system work per tick than a
// scan-mode owner on the same tree; and an agent writing without a journal raises the owner's
// older-build alert once, without changing how it discovers. The watch scenario's journal-mode
// check is in test/bench-sparse-history-journal-watch.test.ts, so each file stays well inside the
// per-file timeout.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSparse } from "./support/bench-sparse.ts";

/** One reconcile interval at the shipped journal.reconcileMs: the shortest window this mode accepts. */
const WINDOW = { windowMs: 60_000 };
/** One of the two active agents writes through an older build, from the warm-up's start. */
const OLDER = { unannounced: 1, active: 2, ...WINDOW };

type Run = Awaited<ReturnType<typeof runSparse>> & {
  info: { alerts?: Record<string, number>; problems: string[] };
};
const perTick = (r: Run): number => (r.counters.metaOps ?? 0) / r.units;

test("journal-sparse-poll in journal mode: every write found, less work than scan per tick, an older build alerted once", async () => {
  const [scan, journal, older] = (await Promise.all([
    runSparse("journal-sparse-poll", { mode: "scan", ...WINDOW }),
    runSparse("journal-sparse-poll", { mode: "journal", ...WINDOW }),
    runSparse("journal-sparse-poll", { mode: "journal", ...OLDER }),
  ])) as Run[];

  for (const r of [scan, journal, older])
    assert.deepEqual(r.info.missed, { state: 0, record: 0 }, "every write found within the settle");
  assert.equal(scan.info.alerts, undefined, "scan mode builds no journal alerts");
  assert.deepEqual(
    { unannounced: journal.info.alerts?.unannounced, alerts: journal.info.alerts?.alerts },
    { unannounced: 0, alerts: 0 },
  );
  assert.ok(perTick(journal) < perTick(scan), `${perTick(journal)} against ${perTick(scan)}`);
  // An older build's writes are found by the reconcile scan and alerted once; nothing else changes.
  assert.equal(older.info.alerts?.alerts, 1, JSON.stringify(older.info.alerts));
  assert.ok((older.info.alerts?.unannounced ?? 0) > 0);
  assert.equal(
    older.info.problems.filter((l) => l.startsWith("alert:")).length,
    1,
    JSON.stringify(older.info.problems),
  );
  assert.ok(perTick(older) < perTick(scan), `${perTick(older)} against ${perTick(scan)}`);
});

test("journal-sparse-poll refuses a window that is not a whole multiple of journal.reconcileMs in journal mode", async () => {
  await assert.rejects(
    runSparse("journal-sparse-poll", { mode: "journal", windowMs: 6_000 }),
    /whole multiple of journal\.reconcileMs/,
  );
  // Scan mode takes any window.
  await runSparse("journal-sparse-poll", { mode: "scan", windowMs: 6_000 });
});
