import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { serviceWorld } from "../../test/support/service-harness.ts";
import type { MailboxChange } from "../ports/store.ts";
import { agentState } from "../../test/support/store-fixtures.ts";
import { randomUUID } from "node:crypto";
import { createProcessJournal } from "../store/journal-notifier.ts";
import { buildStores, OwnerSide, type OwnerSideInput } from "./owner-side.ts";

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

// #254: the process's notifier is built once by the composition root and shared by every store it
// builds; a root that passes none gets stores that announce nothing.
test("buildStores hands the change sink to the mailbox store it builds, and builds none without one", (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const changes: MailboxChange[] = [];
  const input = {
    dataRoot: w.dir,
    agentDir: w.dir,
    scopeId: "scope-session",
    settings: () => w.settings,
    clock: w.clock,
    ids: w.ids,
    logger: w.logger,
  };
  const quiet = buildStores(input);
  quiet.store.writeState(
    quiet.store.locate("scope-session", "quiet"),
    agentState({ label: "quiet" }),
  );
  assert.equal(changes.length, 0);
  const loud = buildStores({ ...input, notices: { announce: (c) => void changes.push(c) } });
  loud.store.writeState(loud.store.locate("scope-session", "loud"), agentState({ label: "loud" }));
  assert.deepEqual(
    changes.map((c) => c.kind),
    ["state"],
  );
});

// #280: in scan mode the status tracker keeps the store watch and is not one of the follower's
// subscribers (journal mode's wiring is test/journal-owner-side.test.ts's).
// TODO(#320): remove with scan mode.
for (const mode of ["scan"] as const) {
  test(`owner side: journal.mode ${mode} keeps the status tracker on the store watch`, async (t) => {
    const w = serviceWorld();
    t.after(w.cleanup);
    const settings = structuredClone(w.settings);
    settings.journal.mode = mode;
    const journal = createProcessJournal({
      dataRoot: w.dir,
      settings: () => settings,
      clock: w.clock,
      host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
      runId: () => randomUUID(),
      pid: process.pid,
      version: "test",
      schedule: (fn) => fn(),
    });
    t.after(() => journal.close());
    let subscribers = 0;
    const follower = journal.follower;
    const spied = {
      ...journal,
      follower: {
        subscribe: (fn: Parameters<typeof follower.subscribe>[0]) => {
          subscribers++;
          return follower.subscribe(fn);
        },
        poll: () => follower.poll(),
        wakeOnChange: () => follower.wakeOnChange(),
        close: () => follower.close(),
      },
    };
    const watch = t.mock.method(w.store, "watchAll", () => () => {});
    const side = new OwnerSide({
      common: { ...w.deps, settings },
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
      retention: false,
    } satisfies OwnerSideInput);
    t.after(() => side.status.stop());
    const before = subscribers;
    await side.status.start();
    assert.equal(watch.mock.callCount(), 1, "the tracker watches the store");
    assert.equal(subscribers, before, "and does not hear the follower");
  });
}

// #256: the composition root hands the retention lifecycle the process journal, so the journal's
// dead-series removal runs with every retention pass.
test("owner side: the retention lifecycle runs the process journal's sweep", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  let sweeps = 0;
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
