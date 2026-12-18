// A real FileMailboxStore on a temporary directory with the tree's own change-journal notifier, for
// the write-path scenarios (journal-write-append, journal-write-state, journal-first-write). Not a
// scenario itself. The notifier mode comes from PELEGATE_BENCH_JOURNAL:
//   unset or "real"  the tree's notifier as shipped (head); a tree without one (the parent) has none
//   "none"           no notifier, the baseline on any tree
//   "fsync"          negative control: the notifier's file system also fsyncs after every notice,
//                    which the gate must show as a clear slowdown, or the gate proves nothing
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { importFrom } from "./load-tree.ts";

const SUPPORT = "packages/pelegate/test/support";

export type JournalBenchMode = "real" | "none" | "fsync";

export function benchMode(): JournalBenchMode {
  const value = process.env.PELEGATE_BENCH_JOURNAL ?? "real";
  if (value !== "real" && value !== "none" && value !== "fsync") {
    throw new Error(
      `PELEGATE_BENCH_JOURNAL is "${value}"; use real, none or fsync (unset means real).`,
    );
  }
  return value;
}

export interface JournalWriteWorld {
  mode: JournalBenchMode;
  /** True when the notifier is in play on this tree (false on a tree that predates it, or in "none"). */
  announcing: boolean;
  /** Notices the notifier appended; 0 when it is not in play. */
  written(): number;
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
  if (mode !== "none") {
    try {
      const [notifierMod, fsMod] = await Promise.all([
        importFrom(tree, "packages/pelegate/src/store/journal-notifier.ts"),
        importFrom(tree, "packages/pelegate/src/journal/fs.ts"),
      ]);
      const real = fsMod.nodeJournalFs;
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
          : real;
      const settings = fixtures.settingsWith();
      notifier = notifierMod.createJournalNotifier({
        dataRoot,
        settings: () => settings,
        clock: new fakeClock.FakeClock(Date.now()),
        host: () => ({ ok: true, hostId: "bench-host", hostname: "bench" }),
        runId: () => crypto.randomUUID(),
        pid: process.pid,
        version: "bench",
        fs,
      });
    } catch (error) {
      if ((error as { code?: string }).code !== "ERR_MODULE_NOT_FOUND") throw error;
      // the parent tree has no notifier: its write path is the baseline as it stands
    }
  }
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
    written: () => notifier?.stats().written ?? 0,
    store,
    mailbox: store.locate("bench-scope", "worker"),
    fixtures,
    close: () => notifier?.close(),
  };
}
