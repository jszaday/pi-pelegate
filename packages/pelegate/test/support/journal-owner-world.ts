// The owner side's discovery world for the end-to-end journal tests (#281,
// docs/design-mailbox-journal.md sections 5.6 and 7.2): `OwnerSide` as the roots build it, over the
// real store announcing through a real process journal, the real follower, reconcile scheduler,
// owner watcher and status tracker. A child that announces is stood in for by a second store with
// a process journal of its own; an older build by a store with no journal hook.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import type { JournalSubscriber } from "../../src/ports/journal-follower.ts";
import type { Settings } from "../../src/settings/schema.ts";
import { KINDS } from "../../src/kinds/registry.ts";
import { OwnerSide, type OwnerSideInput } from "../../src/runtime/owner-side.ts";
import { unannouncedWaitMs } from "../../src/services/journal-alerts.ts";
import { createProcessJournal, type ProcessJournal } from "../../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { serviceWorld, type ServiceWorld } from "./service-harness.ts";
import { FakeSessions, launchAgent, settle } from "./status-world.ts";
import { settingsWith } from "./store-fixtures.ts";

/**
 * Owner time until a change a reconcile scan found is judged: the alerts' wait, then the follower
 * batch that runs the judgement, up to one poll later (#310's early polls move the poll's phase).
 */
export const judged = (settings: Settings): number =>
  unannouncedWaitMs(settings) + settings.mailbox.watchFallbackPollMs;

export type Hooks = { after(fn: () => unknown): void; mock: test.TestContext["mock"] };

export function processJournal(
  t: Hooks,
  w: ServiceWorld,
  settings: Settings,
  schedule: (fn: () => void) => void = (fn) => fn(),
): ProcessJournal {
  const journal = createProcessJournal({
    dataRoot: w.dir,
    settings: () => settings,
    clock: w.clock,
    host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
    schedule,
  });
  t.after(() => journal.close());
  return journal;
}

export function storeOf(
  w: ServiceWorld,
  settings: Settings,
  journal?: ProcessJournal,
): FileMailboxStore {
  return new FileMailboxStore({
    mailboxRoot: join(w.dir, "mailboxes"),
    peersRoot: join(w.dir, "peers"),
    locksDir: join(w.dir, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock: w.clock,
    logger: w.logger,
    ...(journal ? { notices: journal.notices } : {}),
  });
}

/**
 * `fresh`: the agent is launched by a store with no journal hook, so the data root has no journal
 * until the first announced write after the owner starts (a fresh data root).
 */
export async function ownerSide(
  t: Hooks,
  patch: Parameters<typeof settingsWith>[0] = {},
  options: { fresh?: boolean; startTime?: number } = {},
) {
  const settings = settingsWith(patch);
  const base = serviceWorld({ settings, startTime: options.startTime });
  t.after(base.cleanup);
  /** The owner's own notifier drains when `drain()` is called, so a test can fill its queue. */
  const queued: (() => void)[] = [];
  const drain = () => {
    for (const fn of queued.splice(0)) fn();
  };
  const journal = processJournal(t, base, settings, (fn) => void queued.push(fn));
  const w: ServiceWorld = { ...base, store: storeOf(base, settings, journal) };
  // The child's process, which announces through a series of its own.
  const childJournal = processJournal(t, base, settings);
  const child = storeOf(base, settings, childJournal);
  // An older build writing the same tree: no notice ever.
  const older = storeOf(base, settings);
  const agent = await launchAgent(options.fresh ? { ...base, store: older } : w, {
    label: "worker",
    state: { contextPercent: 5 },
  });
  if (!options.fresh) drain(); // the journal exists before the owner starts
  // Spy on the process follower: who subscribes.
  const subscribers = new Set<JournalSubscriber>();
  const follower = journal.follower;
  const spied: ProcessJournal = {
    ...journal,
    follower: {
      subscribe: (fn) => {
        subscribers.add(fn);
        const off = follower.subscribe(fn);
        return () => {
          subscribers.delete(fn);
          off();
        };
      },
      poll: () => follower.poll(),
      wakeOnChange: () => follower.wakeOnChange(),
      scopeDigest: (scopeId) => follower.scopeDigest(scopeId),
      close: () => follower.close(),
    },
  };
  /** Mailboxes a per-mailbox store watch was opened on, and closed on: the journal path opens none. */
  const opened: string[] = [];
  const closed: string[] = [];
  const realWatch = w.store.watch.bind(w.store);
  w.store.watch = (mailbox, fn) => {
    opened.push(mailbox);
    const off = realWatch(mailbox, fn);
    return () => {
      closed.push(mailbox);
      off();
    };
  };
  /** Scans the reconcile scheduler ran (other services scan the scope too). */
  const scans: number[] = [];
  /** Listings the status tracker made of its own (#365: the reconcile scan is its full read). */
  const trackerListings: number[] = [];
  const realScan = w.store.scan.bind(w.store);
  w.store.scan = (...args: Parameters<typeof realScan>) => {
    const stack = new Error().stack ?? "";
    if (/journal-reconcile\.ts/.test(stack)) scans.push(w.clock.now());
    if (/status-tracker\.ts/.test(stack)) trackerListings.push(w.clock.now());
    return realScan(...args);
  };
  const side = new OwnerSide({
    trustsProject: () => true,
    common: { ...w.deps, settings },
    hc: w.hc,
    stores: {
      dataRoot: w.dir,
      store: w.store,
      evidence: w.evidence,
      sessions: new FakeSessions() as never,
      journal: spied,
    },
    notifier: w.notifier,
    catalog: {} as never,
    deps: { host: {} } as never,
    ownerModel: () => undefined,
    retention: false,
  } satisfies OwnerSideInput);
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    await side.stopServices();
  });
  await side.start(abort.signal);
  // The scheduler's start scan, which the status tracker takes as its full read.
  await w.clock.advanceAsync(settings.ui.statusReloadCoalesceMs);
  await settle();
  const row = () => side.status.snapshot().agents.find((a) => a.label === "worker");
  const tick = async (ms = settings.mailbox.watchFallbackPollMs) => {
    drain();
    await w.clock.advanceAsync(ms);
    drain();
    await settle();
  };
  return {
    w,
    settings,
    side,
    agent,
    child,
    older,
    journal,
    drain,
    subscribers,
    opened,
    closed,
    scans,
    trackerListings,
    row,
    tick,
  };
}
