import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { serviceWorld } from "../../test/support/service-harness.ts";
import { OwnerSide, type OwnerSideInput } from "./owner-side.ts";

// The composition root hands the recovery service the mailbox store as its lease, so the store-wide
// cleanup of every session of one data root runs under the store's lease (#204).
test("owner side: the retention pass runs its store-wide cleanup under the data root's lease", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const intervals: number[] = [];
  const real = w.store.runExclusiveSweep.bind(w.store);
  w.store.runExclusiveSweep = (interval, sweep) => {
    intervals.push(interval);
    return real(interval, sweep);
  };
  const side = new OwnerSide({
    common: w.deps,
    hc: w.hc,
    stores: { dataRoot: w.dir, store: w.store, evidence: w.evidence, sessions: {} as never },
    notifier: w.notifier,
    catalog: {} as never,
    deps: { host: {} } as never,
    ownerModel: () => undefined,
    retention: false,
  } satisfies OwnerSideInput);
  await side.recovery.collectGarbage();
  assert.deepEqual(intervals, [w.settings.mailbox.gcIntervalMs]);
  assert.equal(
    existsSync(join(w.dir, "locks", "retention-sweep.json")),
    true,
    "the stamp lands in the data root's locks directory",
  );
  // The same data root, a second session: the lease it finds is the first one's, so it skips.
  await side.recovery.collectGarbage();
  assert.equal(intervals.length, 2);
  assert.ok(w.logger.at("info").some((l) => /store-wide cleanup skipped/.test(l.message)));
});
