// A real FileMailboxStore on a temporary directory with the tree's own change-journal notifier, for
// the write-path scenarios (journal-write-append, journal-write-state, journal-first-write). Not a
// scenario itself. The notifier mode comes from PELEGATE_BENCH_JOURNAL:
//   unset or "real"  the tree's notifier as shipped (head); a tree without one (the parent) has none
//   "none"           no notifier, the baseline on any tree
//   "fsync"          negative control: the notifier's file system also fsyncs after every notice,
//                    which the gate must show as a clear slowdown, or the gate proves nothing
//   "slow"           negative control of the default gate (scripts/bench/journal-default-gate.ts):
//                    every notice write also sleeps SLOW_NOTICE_MS, a write cost sized so that at
//                    the gate workload's write rate it exceeds any read-side saving measured, so
//                    the gate must judge it a fail
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Counters } from "./counters.ts";
import { importFrom } from "./load-tree.ts";
import { Meter } from "./status-world.ts";

const SUPPORT = "packages/pelegate/test/support";
const NOTIFIER = "packages/pelegate/src/store/journal-notifier.ts";

export type JournalBenchMode = "real" | "none" | "fsync" | "slow";

/**
 * The "slow" control's added cost per notice. Bench parameter, not a product setting: at the gate
 * workload's 1.2 writes per owner second it adds 120 ms per owner second, about twice the saving
 * measured at 256 idle agents (docs/design-mailbox-journal.md section 13, slice 7).
 */
export const SLOW_NOTICE_MS = 100;

export function benchMode(): JournalBenchMode {
  const value = process.env.PELEGATE_BENCH_JOURNAL ?? "real";
  if (value !== "real" && value !== "none" && value !== "fsync" && value !== "slow") {
    throw new Error(
      `PELEGATE_BENCH_JOURNAL is "${value}"; use real, none, fsync or slow (unset means real).`,
    );
  }
  return value;
}

/**
 * Drains the notifier outside the timed section and adds the work it did (writes, fsyncs, links) to
 * `meter`'s counters without touching its wall time: the timed unit is the store write as its caller
 * sees it, the counters still show what the journal costs, so the fsync control is flagged.
 */
export async function drainCounted(world: JournalWriteWorld, counters: Counters, meter: Meter) {
  const drain = new Meter(counters);
  await drain.step(async () => world.drain());
  for (const [name, value] of Object.entries(drain.counters))
    meter.counters[name] = (meter.counters[name] ?? 0) + value;
}

export interface JournalWriteWorld {
  mode: JournalBenchMode;
  /** True when the notifier is in play on this tree (false on a tree that predates it, or in "none"). */
  announcing: boolean;
  /** True when this tree has a notifier and the mode asks for it: the scenarios must then see notices, or fail. */
  expectAnnouncing: boolean;
  /** Notices the notifier appended; 0 when it is not in play. */
  written(): number;
  /** Appends the queued notices now (the notifier otherwise drains on a later turn); a no-op without a notifier. */
  drain(): void;
  store: any;
  mailbox: string;
  fixtures: any;
  close(): void;
}

/** A store over `dataRoot` (created if needed), wired to a notifier per the mode when the tree has one. */
export async function openJournalWriteWorld(
  tree: string,
  dataRoot: string,
): Promise<JournalWriteWorld | { skipped: string }> {
  let mods: any[];
  try {
    mods = await Promise.all([
      importFrom(tree, "packages/pelegate/src/store/mailbox.ts"),
      importFrom(tree, "packages/pelegate/src/kinds/registry.ts"),
      importFrom(tree, `${SUPPORT}/store-fixtures.ts`),
      importFrom(tree, `${SUPPORT}/fake-clock.ts`),
    ]);
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND")
      return {
        skipped: `journal write scenarios need modules this tree lacks: ${(error as Error).message}`,
      };
    throw error;
  }
  const [mailbox, registry, fixtures, fakeClock] = mods;
  const mode = benchMode();
  let notifier: any;
  // Only a tree that genuinely lacks the notifier file is a baseline; any other import failure on a
  // tree that has it is a defect and must not pass as "no notifier".
  const hasNotifier = existsSync(join(tree, NOTIFIER));
  if (mode !== "none" && hasNotifier) {
    try {
      const [notifierMod, fsMod] = await Promise.all([
        importFrom(tree, NOTIFIER),
        importFrom(tree, "packages/pelegate/src/journal/fs.ts"),
      ]);
      const real = fsMod.nodeJournalFs;
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      const fs =
        mode === "fsync"
          ? {
              ...real,
              write: (fd: number, data: Uint8Array) => {
                const n = real.write(fd, data);
                real.fsync(fd);
                return n;
              },
            }
          : mode === "slow"
            ? {
                ...real,
                write: (fd: number, data: Uint8Array) => {
                  const n = real.write(fd, data);
                  Atomics.wait(sleeper, 0, 0, SLOW_NOTICE_MS);
                  return n;
                },
              }
            : real;
      // Named, not the default: a tree whose default was scan announces in any other mode.
      const settings = fixtures.settingsWith({ journal: { mode: "journal" } });
      notifier = notifierMod.createJournalNotifier({
        dataRoot,
        settings: () => settings,
        clock: new fakeClock.FakeClock(Date.now()),
        host: () => ({ ok: true, hostId: "bench-host", hostname: "bench" }),
        runId: () => crypto.randomUUID(),
        pid: process.pid,
        version: "bench",
        fs,
        // Held until drain(), so no journal work lands inside a timed store write.
        schedule: () => undefined,
      });
    } catch (error) {
      throw new Error(
        `journal write scenarios: the tree has ${NOTIFIER} but it could not be loaded or built (${(error as Error).message}); fix the import instead of measuring a baseline in its place.`,
        { cause: error },
      );
    }
  }
  const expectAnnouncing = mode !== "none" && hasNotifier;
  if (expectAnnouncing && !notifier)
    throw new Error("journal write scenarios: the notifier was not built.");
  const settings = fixtures.settingsWith();
  mkdirSync(dataRoot, { recursive: true });
  const store = new mailbox.FileMailboxStore({
    mailboxRoot: join(dataRoot, "mailboxes"),
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
    kinds: registry.KINDS,
    settings: () => settings,
    clock: new fakeClock.FakeClock(Date.now()),
    ...(notifier ? { notices: notifier } : {}),
  });
  return {
    mode,
    announcing: notifier !== undefined,
    expectAnnouncing,
    written: () => notifier?.stats().written ?? 0,
    drain: () => notifier?.flush(),
    store,
    mailbox: store.locate("bench-scope", "worker"),
    fixtures,
    close: () => notifier?.close(),
  };
}
