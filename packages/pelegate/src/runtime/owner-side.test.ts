import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { serviceWorld, type ServiceWorld } from "../../test/support/service-harness.ts";
import type { MailboxChange } from "../ports/store.ts";
import { agentState } from "../../test/support/store-fixtures.ts";
import { randomUUID } from "node:crypto";
import { createProcessJournal } from "../store/journal-notifier.ts";
import { FileOwnerPresence } from "../store/owner-presence.ts";
import { buildStores, OwnerSide, type OwnerSideInput } from "./owner-side.ts";

/** The process journal a composition root builds, over the world's data root. */
function processJournal(t: { after(fn: () => unknown): void }, w: ServiceWorld) {
  const journal = createProcessJournal({
    dataRoot: w.dir,
    settings: () => w.settings,
    clock: w.clock,
    host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
  });
  t.after(() => journal.close());
  return journal;
}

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
    stores: {
      dataRoot: w.dir,
      store: w.store,
      evidence: w.evidence,
      sessions: {} as never,
      journal: processJournal(t, w),
    },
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

// #254: the process's notifier is built once by the composition root and shared by every store it
// builds.
test("buildStores hands the process journal's notifier to the mailbox store it builds", (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const journal = processJournal(t, w);
  const changes: MailboxChange[] = [];
  t.mock.method(journal.notices, "announce", (c: MailboxChange) => void changes.push(c));
  const stores = buildStores({
    dataRoot: w.dir,
    agentDir: w.dir,
    scopeId: "scope-session",
    settings: () => w.settings,
    clock: w.clock,
    ids: w.ids,
    logger: w.logger,
    journal,
  });
  assert.equal(stores.journal, journal);
  stores.store.writeState(stores.store.locate("scope-session", "a"), agentState({ label: "a" }));
  assert.deepEqual(
    changes.map((c) => c.kind),
    ["state"],
  );
});

// #256: the composition root hands the retention lifecycle the process journal, so the journal's
// dead-series removal runs with every retention pass.
test("owner side: the retention lifecycle runs the process journal's sweep", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  let sweeps = 0;
  const journal = processJournal(t, w);
  const spied = {
    ...journal,
    sweep: (signal?: AbortSignal) => {
      sweeps += 1;
      return journal.sweep(signal);
    },
  };
  const side = new OwnerSide({
    common: w.deps,
    hc: w.hc,
    stores: {
      dataRoot: w.dir,
      store: w.store,
      evidence: w.evidence,
      sessions: {} as never,
      journal: spied,
    },
    notifier: w.notifier,
    catalog: {} as never,
    deps: { host: {} } as never,
    ownerModel: () => undefined,
    retention: true,
  } satisfies OwnerSideInput);
  const retention = side.retention!;
  t.after(() => retention.stop());
  await retention.start();
  await w.clock.advanceAsync(0);
  // The store's sweep runs first on real files, which the fake clock cannot flush.
  await retention.whenIdle();
  assert.equal(sweeps, 1);
});

// #26: the composition root wires the owner records, or no owner outside hc is ever proven gone.
test("owner side: it claims its session on recovery and releases it when the services stop", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const side = new OwnerSide({
    common: w.deps,
    hc: w.hc,
    stores: {
      dataRoot: w.dir,
      store: w.store,
      evidence: w.evidence,
      sessions: {} as never,
      journal: processJournal(t, w),
    },
    notifier: w.notifier,
    catalog: {} as never,
    deps: { host: {} } as never,
    ownerModel: () => undefined,
    retention: false,
  } satisfies OwnerSideInput);
  const another = new FileOwnerPresence({
    root: join(w.dir, "owners"),
    hostId: () => "host-a",
  });
  await side.recovery.recover();
  assert.equal(another.judge(w.identity.sessionId), "alive");
  await side.stopServices();
  assert.equal(another.judge(w.identity.sessionId), "dead");
});
