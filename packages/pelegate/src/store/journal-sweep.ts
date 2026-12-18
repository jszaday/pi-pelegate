// Dead-series removal (docs/design-mailbox-journal.md sections 5.5 and 12.5; #256). Every process
// that writes opens a series `<journal>/<epoch>/<host>/<series>/` with a presence record
// `<journal>/registry/<host>/<series>.json` and holds the series lock
// `<locks>/journal-series-<host>-<series>` for its life. Nothing removed a dead series before this,
// and every follower lists every host directory on each poll and looks up each series' recorded end
// when it starts, so dead series cost every reader on a long-lived data root.
//
// Decisions (each with its reason in section 5.5):
// - Runs from the retention lifecycle every `mailbox.gcIntervalMs`, in every owner session, outside
//   the data root's store-wide sweep lease: that lease lets one session of any host sweep per
//   interval, and only the owning host can prove its own writers dead. Sessions of one host that
//   sweep at once are serialised per series by the series lock.
// - A series of THIS host is removed only when (1) its registry record is absent or older than
//   `journal.registryStaleMs` (a live writer refreshes it every `journal.registryRefreshMs`; this is
//   also the guard against a colliding host identifier, section 12.4), (2) nothing of it (its
//   directories, their files, its record) was written within `journal.segmentRetentionMs`, and
//   (3) the sweep claims its series lock: an absent lock, or one whose holder the lock code proves
//   gone on this host (pid plus, on Linux, boot id and start ticks, so a reused pid is not the
//   writer). A live holder keeps the series (`keptLive`, which also counts a lock held by another
//   session's sweep of the same series at that moment); a lock that cannot be verified keeps it,
//   and the pass raises one issue naming a few such series and counting the rest, asking the owner
//   to look (red line 5). Under the lock the record and the newest time are read again and must be
//   unchanged; then the segment directories are removed, the record last, and the lock released,
//   so a crash part-way leaves a state the next sweep finishes. Two sweeps of one host at once are
//   expected: a series or segment the other one removed first is "already gone", never an issue.
// - A series of ANOTHER host identifier cannot be proven dead here (its pid means nothing on this
//   machine, #40), so it only ages out: nothing of it written, and its record not refreshed, within
//   `journal.foreignSeriesRetentionMs` (a day by default; section 12.5 says why, and that the owner
//   accepted this reading of red line 5). Each such removal is logged at info. Its lock is never claimed or touched, so the
//   lock of a crashed foreign process stays until `pelegate journal forget-host`. The identity
//   re-check is the same. A host that is in fact alive after that long loses notices, not only
//   time: its writer finds the series gone at its next registry refresh or segment rotation,
//   whichever comes first, and opens a new series, but notices it appended in between went to
//   files no reader will open; readers that had the series saw it vanish and ran the reconcile
//   scan, and those notices are found only by the periodic reconcile scan, within
//   `journal.reconcileMs` (section 7.4).
// - Readers are not tracked. A follower polls every `mailbox.watchFallbackPollMs` (1 s), so a series
//   untouched for `journal.segmentRetentionMs` (ten minutes, at least two reconcile intervals) was
//   read long ago; one that lagged past that sees the series vanish (`vanished`) or a segment go
//   (`missing-segment`), both reasons to reconcile, so the cost is a scan, never a lost change. A
//   follower that had read a series to its end and retired it does not report its removal.
// - Leftovers: abandoned temporary files of the atomic writes (`<name>.<pid>.<hex>.tmp`) in this
//   host's registry and stats directories once older than `journal.segmentRetentionMs` and their pid
//   is not alive here (a live pid, even a reused one, keeps the file); another host's, and the
//   marker's in the journal directory (whose host is unknown), once older than
//   `journal.foreignSeriesRetentionMs`. Series locks of this host with no series left and a dead
//   holder (a sweep that crashed after the record): claimed and released. Empty host directories of
//   other hosts, empty host directories of this host in an epoch other than the marker's, and empty
//   epoch directories other than the marker's, once this sweep emptied them or they are older than
//   the host's window; the marker's epoch and this host's directory in it are never removed, and
//   when the marker cannot be read no epoch is treated as old.
// - Nothing follows a symlink: every entry is judged by lstat, and only real directories and regular
//   files are removed. That includes the journal directory itself: when it is a link the sweep
//   removes nothing and raises one issue.
// - Turns: discovery lists names only, one call per directory with a turn of the event loop after
//   each; judgement then looks at the cheapest evidence first (the record's mtime and refresh time,
//   then each directory's mtime) and lists segments only for a series that may be old, so a live or
//   young series costs one to three calls; every removal takes a turn, and every
//   `mailbox.gcBatchSize` series judged another. Measured with scripts/bench/journal-dead-series.ts
//   --foreign, one sweep over 10,000 series of another host all within the window: 10,032 file calls
//   and at most 28 ms without a turn on one machine (60,056 calls and 79 ms before the cheap look), and
//   with 1 ms per file call, 1,000 such series hold the loop at most 19 ms (1.08 s before).
// - Never throws for a file-system problem: each is an issue (capped at `mailbox.issueLimit`) and the
//   rest of the pass goes on; only an abort rejects.
import { lstatSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isHostId, isIdentifier } from "../journal/format.ts";
import { isNotFound } from "../journal/fs.ts";
import { markerPath } from "../journal/migration.ts";
import type { JournalSweepReport } from "../ports/journal-sweep.ts";
import type { Clock, Logger } from "../ports/runtime.ts";
import type { Settings } from "../settings/schema.ts";
import { journalSeriesLockPath, seriesOfLockName } from "./journal-lock.ts";
import {
  ProcessLockHeldByOtherHostError,
  ProcessLockOccupiedError,
  ProcessLockUnverifiableError,
  acquireProcessLock,
  readJournalLockStatus,
} from "./lock.ts";

const REGISTRY_DIR = "registry"; // pelegate-protocol: presence records live under <journal>/registry/<host>/ (design 5.1)
const STATS_DIR = "stats"; // pelegate-protocol: the shadow stats directory directly under the journal directory
const RECORD_SUFFIX = ".json"; // pelegate-protocol: a registry record is <series>.json
const EPOCH_NAME = /^[0-9a-f]{32}$/; // pelegate-protocol: an epoch directory name (32 lowercase hex, design 5.1)
const TEMP_NAME = /^.+\.([1-9][0-9]*)\.[0-9a-f]+\.tmp$/; // pelegate-protocol: writeFileAtomic's temporary <name>.<pid>.<hex>.tmp (journal/fs.ts)
const LOCK_LABEL = "journal series lock";
const UNVERIFIABLE_SHOWN = 3; // pelegate-protocol: series named in the one unverifiable-lock issue of a pass; the rest are counted

/** What an entry is, by lstat: a symlink is neither a file nor a directory. */
export interface SweepEntry {
  mtimeMs: number;
  isFile: boolean;
  isDirectory: boolean;
}

/** The calls the sweep makes on the journal, so a test can interleave a writer or fail one. */
export interface SweepFs {
  list(dir: string): string[];
  lstat(path: string): SweepEntry;
  readFile(path: string): Uint8Array;
  unlink(path: string): void;
  /** Removes an empty directory only (rmdir). */
  rmdir(path: string): void;
}

export const nodeSweepFs: SweepFs = {
  list: (dir) => readdirSync(dir),
  lstat: (path) => {
    const s = lstatSync(path);
    return {
      mtimeMs: s.mtimeMs,
      isFile: s.isFile(),
      isDirectory: s.isDirectory(),
    };
  },
  readFile: (path) => readFileSync(path),
  unlink: (path) => unlinkSync(path),
  rmdir: (path) => rmdirSync(path),
};

/** The holder of a series lock as the sweep reads it. */
export interface SeriesLockHolder {
  hostId: string;
  runId: string;
  pid: number;
  /** False only for a holder of this host proven gone; undefined for another host's. */
  live: boolean | undefined;
}

export type SeriesLockClaim =
  | { kind: "claimed"; release: () => void }
  | { kind: "busy" }
  | { kind: "unverifiable"; cause: string };

/** The series lock as the sweep uses it; `store/lock.ts` by default, a stand-in in tests. */
export interface SeriesLocks {
  /** Undefined when absent; throws when the lock cannot be verified. */
  read(hostId: string, series: string): SeriesLockHolder | undefined;
  /** Claims the lock for the sweep's run; succeeds only when it is absent or its holder is proven gone. */
  claim(hostId: string, series: string, runId: string): SeriesLockClaim;
  /** Series named by lock directories that may be this host's (the record must still say so). */
  list(hostId: string): string[];
}

export function nodeSeriesLocks(locksDir: string, localHostId: string): SeriesLocks {
  return {
    read(hostId, series) {
      const status = readJournalLockStatus(
        journalSeriesLockPath(locksDir, hostId, series),
        localHostId,
        LOCK_LABEL,
      );
      return status === undefined
        ? undefined
        : {
            hostId: status.hostId,
            runId: status.runId,
            pid: status.claim.pid,
            live: status.live,
          };
    },
    claim(hostId, series, runId) {
      try {
        const lease = acquireProcessLock(journalSeriesLockPath(locksDir, hostId, series), {
          name: LOCK_LABEL,
          occupiedMessage: `The journal series ${series} is held by a live process`,
          owner: { runId, hostId },
        });
        return { kind: "claimed", release: lease.release };
      } catch (error) {
        if (error instanceof ProcessLockOccupiedError) return { kind: "busy" };
        if (error instanceof ProcessLockUnverifiableError)
          return {
            kind: "unverifiable",
            cause:
              error instanceof ProcessLockHeldByOtherHostError
                ? `recorded for host ${error.holder.hostId}`
                : error.cause instanceof Error
                  ? error.cause.message
                  : error.message,
          };
        throw error;
      }
    },
    list(hostId) {
      let names: string[];
      try {
        names = readdirSync(locksDir);
      } catch (error) {
        if (isNotFound(error)) return [];
        throw error;
      }
      const out: string[] = [];
      for (const name of names) {
        const series = seriesOfLockName(name, hostId);
        if (series !== undefined && isIdentifier(series)) out.push(series);
      }
      return out;
    },
  };
}

export interface JournalSweepOptions {
  /** `<dataRoot>/journal`. */
  journalDir: string;
  /** This host's identifier: only its series can be proven dead. */
  hostId: string;
  settings: () => Settings;
  clock: Clock;
  logger?: Logger;
  /** A fresh UUID per pass: the run id the sweep claims series locks under. */
  runId: () => string;
  locks: SeriesLocks;
  fs?: SweepFs;
  /** Whether a pid of this host is alive: false only when it is proven absent (ESRCH). */
  pidAlive?: (pid: number) => boolean | undefined;
}

/** One series as found: its directories in every epoch and its registry record. */
interface Found {
  dirs: string[];
  record?: string;
}

interface Snapshot {
  /** The record's bytes, or undefined when absent. */
  record: string | undefined;
  /** The newer of the record's refreshedAt and its mtime; -Infinity when absent. */
  recordAt: number;
  /** The newest mtime of the series' directories, their entries and its record. */
  newest: number;
}

/** A record's refreshedAt, or -Infinity when it is unparsable or has none (then its mtime decides). */
function refreshedAt(record: string): number {
  try {
    const parsed = JSON.parse(record) as { refreshedAt?: unknown } | null;
    if (typeof parsed?.refreshedAt === "number" && Number.isFinite(parsed.refreshedAt))
      return parsed.refreshedAt;
  } catch {}
  return Number.NEGATIVE_INFINITY;
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function defaultPidAlive(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return undefined;
  }
}

/** A pass that found nothing to do. */
export function emptySweepReport(): JournalSweepReport {
  return {
    removedSeries: 0,
    removedRecords: 0,
    removedLocks: 0,
    removedTemporaries: 0,
    removedDirectories: 0,
    keptLive: 0,
    keptUnverifiable: 0,
    issues: [],
  };
}

/** One pass of dead-series removal; see the decisions at the top of this file. */
export async function sweepJournal(
  o: JournalSweepOptions,
  signal?: AbortSignal,
): Promise<JournalSweepReport> {
  return new Sweep(o, signal).run();
}

class Sweep {
  readonly #o: JournalSweepOptions;
  readonly #fs: SweepFs;
  readonly #signal: AbortSignal | undefined;
  readonly #now: number;
  readonly #settings: Settings;
  readonly #report: JournalSweepReport = emptySweepReport();
  #checked = 0;
  readonly #unverifiableSeries: string[] = [];

  constructor(o: JournalSweepOptions, signal: AbortSignal | undefined) {
    this.#o = o;
    this.#fs = o.fs ?? nodeSweepFs;
    this.#signal = signal;
    this.#now = o.clock.now();
    this.#settings = o.settings();
  }

  async run(): Promise<JournalSweepReport> {
    const { journalDir } = this.#o;
    let root: SweepEntry;
    try {
      root = this.#fs.lstat(journalDir);
    } catch (error) {
      if (!isNotFound(error))
        // else no journal yet
        this.#issue(
          `the journal directory ${journalDir} could not be read (${errorText(error)}), so its dead series are not removed. Check its permissions.`,
        );
      return this.#report;
    }
    if (!root.isDirectory) {
      // A symlink (or anything else) in the journal's place is not followed, like any other entry;
      // the writers and readers do follow it, so say once that nothing here is removed.
      this.#issue(
        `the journal directory ${journalDir} is not a real directory (a symbolic link?), so its dead series are not removed. Replace the link with the directory it points to.`,
      );
      return this.#report;
    }
    const current = this.#markerEpoch();
    const epochs = this.#names(journalDir).filter(
      (name) => EPOCH_NAME.test(name) && this.#isDir(join(journalDir, name)),
    );
    // host -> series -> what was found
    const hosts = new Map<string, Map<string, Found>>();
    const found = (host: string, series: string): Found => {
      let byHost = hosts.get(host);
      if (!byHost) hosts.set(host, (byHost = new Map()));
      let f = byHost.get(series);
      if (!f) byHost.set(series, (f = { dirs: [] }));
      return f;
    };
    // Discovery lists names only (one call per directory, a turn after each); what each entry is
    // and how old is judged per series below, where the turns are counted.
    for (const epoch of epochs) {
      for (const host of this.#hostDirs(join(journalDir, epoch))) {
        for (const series of this.#names(join(journalDir, epoch, host)))
          if (isIdentifier(series))
            found(host, series).dirs.push(join(journalDir, epoch, host, series));
        this.#signal?.throwIfAborted();
        await this.#turn();
      }
    }
    const registry = join(journalDir, REGISTRY_DIR);
    for (const host of this.#hostDirs(registry)) {
      for (const file of this.#names(join(registry, host))) {
        if (!file.endsWith(RECORD_SUFFIX)) continue;
        const series = file.slice(0, -RECORD_SUFFIX.length);
        if (isIdentifier(series)) found(host, series).record = join(registry, host, file);
      }
      this.#signal?.throwIfAborted();
      await this.#turn();
    }

    const emptied = new Set<string>();
    for (const [host, byHost] of hosts)
      for (const [series, f] of byHost) {
        this.#signal?.throwIfAborted();
        if (await this.#series(host, series, f)) {
          for (const dir of f.dirs) emptied.add(dirname(dir));
          emptied.add(join(registry, host));
        }
        await this.#tick();
      }
    this.#reportUnverifiable();
    await this.#orphanLocks(hosts.get(this.#o.hostId));
    await this.#temporaries(journalDir, registry);
    await this.#emptyDirs(journalDir, registry, epochs, current, emptied);
    return this.#report;
  }

  // -- one series ------------------------------------------------------------------------------

  /** Judges one series and removes it when every condition holds; returns whether it was removed. */
  async #series(host: string, series: string, f: Found): Promise<boolean> {
    const own = host === this.#o.hostId;
    const { registryStaleMs, segmentRetentionMs, foreignSeriesRetentionMs } =
      this.#settings.journal;
    const window = own ? segmentRetentionMs : foreignSeriesRetentionMs;
    const recordWindow = own ? registryStaleMs : foreignSeriesRetentionMs;
    const old = (s: Snapshot): boolean =>
      this.#now - s.newest > window && this.#now - s.recordAt > recordWindow;
    let before: Snapshot | undefined;
    try {
      // The cheap look first: a live or young series costs its record and its directories' own
      // times, and only a candidate has its segments listed.
      if (!this.#mayBeOld(f, Math.max(window, recordWindow), window)) return false;
      before = this.#snapshot(f);
    } catch (error) {
      this.#issue(
        `journal series ${host}/${series} could not be examined for removal (${errorText(error)}); it is kept and examined again at the next sweep. Check the permissions of the journal directory.`,
      );
      return false;
    }
    // Gone (another session's sweep removed it meanwhile), or not a series: nothing to do.
    if (before === undefined || !old(before)) return false;
    let release: (() => void) | undefined;
    if (own) {
      const claimed = this.#claim(host, series);
      if (claimed === undefined) return false;
      release = claimed;
    }
    try {
      // The identity re-check, under the lock for this host: nothing of the series changed since it
      // was judged (a live writer would have refreshed its record or appended).
      const after = this.#snapshot(f);
      if (
        after === undefined ||
        after.record !== before.record ||
        after.newest !== before.newest ||
        !old(after)
      )
        return false;
      return await this.#remove(host, series, f, this.#now - after.newest);
    } catch (error) {
      this.#issue(
        `journal series ${host}/${series} could not be removed (${errorText(error)}); what is left is removed at the next sweep. Check the permissions of the journal directory.`,
      );
      return false;
    } finally {
      if (release) {
        try {
          release();
        } catch (error) {
          this.#issue(
            `the journal series lock of ${host}/${series} could not be released after its series was examined (${errorText(error)}); the next sweep releases it once its holder is proven gone.`,
          );
        }
      }
    }
  }

  /**
   * Claims this host's series lock for the sweep: undefined (and the series kept) when the holder
   * is alive or cannot be proven gone. A holder of another run than the record names is accepted
   * only when proven gone: only the lock's own stale-owner rule, which proved the writer dead, can
   * have replaced the writer's claim (a sweep that crashed under it).
   */
  #claim(host: string, series: string): (() => void) | undefined {
    let holder: SeriesLockHolder | undefined;
    try {
      holder = this.#o.locks.read(host, series);
    } catch (error) {
      this.#unverifiable(host, series, errorText(error));
      return undefined;
    }
    if (holder !== undefined) {
      if (holder.hostId !== host) {
        this.#unverifiable(host, series, `its lock is recorded for host ${holder.hostId}`);
        return undefined;
      }
      if (holder.live !== false) {
        this.#report.keptLive += 1;
        return undefined;
      }
    }
    const claim = this.#o.locks.claim(host, series, this.#o.runId());
    if (claim.kind === "busy") {
      this.#report.keptLive += 1;
      return undefined;
    }
    if (claim.kind === "unverifiable") {
      this.#unverifiable(host, series, claim.cause);
      return undefined;
    }
    return claim.release;
  }

  #unverifiable(host: string, series: string, cause: string): void {
    this.#report.keptUnverifiable += 1;
    this.#unverifiableSeries.push(`${host}/${series} (${cause})`);
  }

  /** One issue per pass for every series kept unverifiable, with the count and the first few. */
  #reportUnverifiable(): void {
    const all = this.#unverifiableSeries.sort();
    if (all.length === 0) return;
    const shown = all.slice(0, UNVERIFIABLE_SHOWN).join(", ");
    const more =
      all.length > UNVERIFIABLE_SHOWN ? ` and ${all.length - UNVERIFIABLE_SHOWN} more` : "";
    this.#issue(
      `${all.length} journal series look dead but their writers cannot be proven gone, so they were kept; nothing is removed by guess: ${shown}${more}. If no pelegate process on this host writes one, remove its series lock under the data root's locks directory by hand, and the next sweep removes the series.`,
    );
  }

  /**
   * False when the series is certainly too young to remove, judged without listing it: its record's
   * mtime and refreshedAt within `recordYoung`, or a directory's own mtime (a new segment renames
   * into it) within `dirYoung`. Also false for an entry that is not a real directory (a symlink is
   * never a series). True means only that the full snapshot must decide.
   */
  #mayBeOld(f: Found, recordYoung: number, dirYoung: number): boolean {
    if (f.record !== undefined) {
      try {
        const entry = this.#fs.lstat(f.record);
        if (this.#now - entry.mtimeMs <= recordYoung) return false;
        if (entry.isFile) {
          const at = refreshedAt(Buffer.from(this.#fs.readFile(f.record)).toString("utf8"));
          if (this.#now - at <= recordYoung) return false;
        }
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
    for (const dir of f.dirs) {
      try {
        const d = this.#fs.lstat(dir);
        if (!d.isDirectory || this.#now - d.mtimeMs <= dirYoung) return false;
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
    return true;
  }

  /**
   * Everything the judgement and its re-check compare. Undefined when nothing of the series is left
   * (another session's sweep removed it: already gone, not a problem) or an entry is not a real
   * directory. Directories that vanished are left out.
   */
  #snapshot(f: Found): Snapshot | undefined {
    let newest = Number.NEGATIVE_INFINITY;
    let present = 0;
    for (const dir of f.dirs) {
      let d: SweepEntry;
      let names: string[];
      try {
        d = this.#fs.lstat(dir);
        if (!d.isDirectory) return undefined;
        names = this.#fs.list(dir);
      } catch (error) {
        if (isNotFound(error)) continue;
        throw error;
      }
      present += 1;
      newest = Math.max(newest, d.mtimeMs);
      for (const name of names) {
        try {
          newest = Math.max(newest, this.#fs.lstat(join(dir, name)).mtimeMs);
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      }
    }
    let record: string | undefined;
    let recordAt = Number.NEGATIVE_INFINITY;
    if (f.record !== undefined) {
      try {
        const entry = this.#fs.lstat(f.record);
        if (!entry.isFile) throw new Error(`${f.record} is not a regular file`);
        record = Buffer.from(this.#fs.readFile(f.record)).toString("utf8");
        // The newer of the two, so neither a record written with a clock behind nor a stale
        // timestamp copied into a fresh file makes a live writer look old.
        recordAt = Math.max(refreshedAt(record), entry.mtimeMs);
        present += 1;
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
    if (present === 0) return undefined;
    return { record, recordAt, newest: Math.max(newest, recordAt) };
  }

  /** Segment directories first, the record last: a crash part-way leaves what the next sweep finishes. */
  async #remove(host: string, series: string, f: Found, idleMs: number): Promise<boolean> {
    for (const dir of f.dirs) {
      let names: string[];
      try {
        names = this.#fs.list(dir);
      } catch (error) {
        if (isNotFound(error)) continue; // already gone
        throw error;
      }
      for (const name of names) {
        const path = join(dir, name);
        let entry: SweepEntry;
        try {
          entry = this.#fs.lstat(path);
        } catch (error) {
          if (isNotFound(error)) continue;
          throw error;
        }
        // A series holds only segment files and their temporaries; anything else stays and makes
        // the rmdir below fail, which is reported.
        if (entry.isDirectory) continue;
        this.#unlinkQuietly(path);
      }
      try {
        this.#fs.rmdir(dir);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
    if (f.record !== undefined) this.#unlinkQuietly(f.record);
    if (f.dirs.length > 0) this.#report.removedSeries += 1;
    else this.#report.removedRecords += 1;
    try {
      // Another host's series is removed by age alone (section 12.5), so each one is logged at info
      // with how long it was idle: an operator can see what was removed and why. This host's own,
      // proven dead under its lock, stays at debug.
      if (host === this.#o.hostId)
        this.#o.logger?.debug("journal sweep: removed a dead series", {
          series: `${host}/${series}`,
          own: true,
        });
      else
        this.#o.logger?.info(
          `journal sweep: removed another host's series ${host}/${series}, idle ${idleMs} ms (journal.foreignSeriesRetentionMs ${this.#settings.journal.foreignSeriesRetentionMs} ms)`,
          { series: `${host}/${series}`, own: false, idleMs },
        );
    } catch {}
    await this.#turn();
    return true;
  }

  // -- leftovers -------------------------------------------------------------------------------

  /** Series locks of this host with no series or record left and a holder proven gone. */
  async #orphanLocks(own: Map<string, Found> | undefined): Promise<void> {
    let names: string[];
    try {
      names = this.#o.locks.list(this.#o.hostId);
    } catch (error) {
      this.#issue(
        `the locks directory could not be listed for leftover journal series locks (${errorText(error)}); they stay until the next sweep.`,
      );
      return;
    }
    for (const series of names) {
      this.#signal?.throwIfAborted();
      await this.#tick();
      if (own?.has(series)) continue;
      let holder: SeriesLockHolder | undefined;
      try {
        holder = this.#o.locks.read(this.#o.hostId, series);
      } catch {
        continue; // unverifiable: not ours to judge, and no series depends on it
      }
      if (holder === undefined || holder.hostId !== this.#o.hostId || holder.live !== false)
        continue;
      const claim = this.#o.locks.claim(this.#o.hostId, series, this.#o.runId());
      if (claim.kind !== "claimed") continue;
      try {
        claim.release();
        this.#report.removedLocks += 1;
      } catch (error) {
        this.#issue(
          `a leftover journal series lock of ${this.#o.hostId}/${series} could not be released (${errorText(error)}); the next sweep tries again.`,
        );
      }
      await this.#turn();
    }
  }

  async #temporaries(journalDir: string, registry: string): Promise<void> {
    const { segmentRetentionMs, foreignSeriesRetentionMs } = this.#settings.journal;
    const dirs: { dir: string; own: boolean }[] = [{ dir: journalDir, own: false }];
    // TODO(#320): the stats directory is shadow mode's; its temporaries go with shadow mode.
    for (const parent of [registry, join(journalDir, STATS_DIR)])
      for (const host of this.#hostDirs(parent))
        dirs.push({ dir: join(parent, host), own: host === this.#o.hostId });
    for (const { dir, own } of dirs) {
      for (const name of this.#names(dir)) {
        const pid = TEMP_NAME.exec(name)?.[1];
        if (pid === undefined) continue;
        this.#signal?.throwIfAborted();
        const path = join(dir, name);
        try {
          const entry = this.#fs.lstat(path);
          if (!entry.isFile) continue;
          const age = this.#now - entry.mtimeMs;
          if (own) {
            if (age <= segmentRetentionMs) continue;
            // A live pid keeps the file, even one a later process reused: only absence is proof.
            if ((this.#o.pidAlive ?? defaultPidAlive)(Number(pid)) !== false) continue;
          } else if (age <= foreignSeriesRetentionMs) continue;
          this.#fs.unlink(path);
          this.#report.removedTemporaries += 1;
        } catch (error) {
          if (!isNotFound(error))
            this.#issue(
              `a leftover journal temporary file in ${dir} could not be removed (${errorText(error)}); the next sweep tries again.`,
            );
        }
        await this.#tick();
      }
    }
  }

  /** Empty directories, never the marker's epoch or this host's directory in it. */
  async #emptyDirs(
    journalDir: string,
    registry: string,
    epochs: string[],
    current: string | undefined,
    emptied: Set<string>,
  ): Promise<void> {
    const { segmentRetentionMs, foreignSeriesRetentionMs } = this.#settings.journal;
    const windowOf = (host: string): number =>
      host === this.#o.hostId ? segmentRetentionMs : foreignSeriesRetentionMs;
    for (const epoch of epochs) {
      const epochDir = join(journalDir, epoch);
      const live = current === undefined || epoch === current;
      for (const host of this.#hostDirs(epochDir)) {
        if (live && host === this.#o.hostId) continue;
        await this.#rmdirIfEmpty(join(epochDir, host), windowOf(host), emptied);
      }
      if (!live) {
        // An empty epoch of a bump in progress is fresh, so the window keeps it.
        if (await this.#rmdirIfEmpty(epochDir, segmentRetentionMs, emptied)) continue;
      }
    }
    for (const host of this.#hostDirs(registry)) {
      if (host === this.#o.hostId) continue;
      await this.#rmdirIfEmpty(join(registry, host), foreignSeriesRetentionMs, emptied);
    }
  }

  async #rmdirIfEmpty(dir: string, window: number, emptied: Set<string>): Promise<boolean> {
    try {
      if (this.#fs.list(dir).length > 0) return false;
      if (!emptied.has(dir) && this.#now - this.#fs.lstat(dir).mtimeMs <= window) return false;
      this.#fs.rmdir(dir);
    } catch {
      // ENOTEMPTY: a writer created a series meanwhile, which is exactly what must win.
      return false;
    }
    emptied.add(dirname(dir));
    this.#report.removedDirectories += 1;
    await this.#turn();
    return true;
  }

  // -- helpers ---------------------------------------------------------------------------------

  /** The marker's epoch in any state (a migration in progress names its epoch too), or undefined. */
  #markerEpoch(): string | undefined {
    try {
      const value = JSON.parse(
        Buffer.from(this.#fs.readFile(markerPath(this.#o.journalDir))).toString("utf8"),
      ) as { epoch?: unknown } | null;
      return isIdentifier(value?.epoch) ? value.epoch : undefined;
    } catch {
      return undefined;
    }
  }

  #hostDirs(parent: string): string[] {
    return this.#names(parent).filter((host) => isHostId(host) && this.#isDir(join(parent, host)));
  }

  #names(dir: string): string[] {
    try {
      return this.#fs.list(dir);
    } catch (error) {
      if (!isNotFound(error))
        this.#issue(
          `the journal directory ${dir} could not be listed for the sweep (${errorText(error)}); what it holds is not removed until it can be. Check its permissions.`,
        );
      return [];
    }
  }

  #isDir(path: string): boolean {
    try {
      return this.#fs.lstat(path).isDirectory;
    } catch {
      return false;
    }
  }

  #unlinkQuietly(path: string): void {
    try {
      this.#fs.unlink(path);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  #issue(text: string): void {
    if (this.#report.issues.length >= this.#settings.mailbox.issueLimit) return;
    if (!this.#report.issues.includes(text)) this.#report.issues.push(text);
  }

  /** A turn every `mailbox.gcBatchSize` checks. */
  async #tick(): Promise<void> {
    this.#checked += 1;
    if (this.#checked % this.#settings.mailbox.gcBatchSize === 0) await this.#turn();
  }

  async #turn(): Promise<void> {
    await this.#o.clock.sleep(0, this.#signal);
  }
}
