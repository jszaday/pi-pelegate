// The writer side of the mailbox change journal, in every mode but scan (docs/design-mailbox-journal.md
// sections 5.1, 5.2, 5.5 and 8; #254). One notifier per process receives every store write after
// the durable step and appends one notice to this process's series. It never throws and never
// blocks a write on a broken journal: any failure moves it to `failing`, raises one issue, and no
// series is opened and no notice is written for `journal.retryMs` (the failed series' registry
// record is still refreshed every `journal.registryRefreshMs`, failed retries included, so its drops
// keep explaining misses, #303); then it opens a NEW series and abandons the old one (fd closed,
// lock released, registry record removed).
//
// The series opens lazily on the first announced write, so a process that never writes creates
// nothing. Opening runs the migration with one non-waiting lock attempt, claims the series lock
// (held for the life of the process, so the retention sweep can rely on it) and writes the presence
// record `<journal>/registry/<host>/<series>.json`, refreshed on a timer. `journal.mode` = `scan`
// makes every announce a no-op that never touches the disk. A switch to `scan` while the process runs
// leaves an open series open and does not stop either refresh (the open series' and a failed one's):
// both continue until close, with state `off` on the record, so a switch back resumes the series.
//
// Dropped notices are evidence for the owner's shadow (#271): a miss a drop explains must not be
// blamed on an older build. The registry record carries the drop count; the first drop of a healthy
// series is published at the drain that follows it, not at the next refresh, and a process that
// closes within journal.registryStaleMs of its last drop keeps its record, marked `closedAt`, so the
// evidence outlives the process until it goes stale (the retention sweep, store/journal-sweep.ts, removes it with the series).
import { randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import { isIdentifier } from "../journal/format.ts";
import { nodeJournalFs, type JournalFs } from "../journal/fs.ts";
import { migrate, type MigrationLock } from "../journal/migration.ts";
import { encodeNotice, scopeDigest, type Notice } from "../journal/notice.ts";
import { JournalError } from "../journal/errors.ts";
import { SeriesWriter } from "../journal/writer.ts";
import type { JournalFollower } from "../ports/journal-follower.ts";
import type { JournalSweepReport } from "../ports/journal-sweep.ts";
import type { MailboxChange, MailboxChangeSink } from "../ports/store.ts";
import type { Clock, Logger, TimerHandle } from "../ports/runtime.ts";
import type { Settings } from "../settings/schema.ts";
import { createJournalFollower } from "./journal-follower.ts";
import { createMigrationLock, journalSeriesLockPath } from "./journal-lock.ts";
import { emptySweepReport, nodeSeriesLocks, sweepJournal } from "./journal-sweep.ts";
import { claimProcessLock } from "./lock.ts";
import { MAILBOX_DIR_PATTERN } from "./paths.ts";

const JOURNAL_DIR = "journal"; // pelegate-protocol: the journal's directory name under the data root (design 5.1)
const REGISTRY_DIR = "registry"; // pelegate-protocol: presence records live under <journal>/registry/<host>/ (design 5.1)
const LOCKS_DIR = "locks"; // pelegate-protocol: the data root's locks directory, which holds each series lock
const SERIES_RANDOM_BYTES = 4; // pelegate-protocol: random bytes in a series name, beside the start time and pid
const SERIES_TIME_RADIX = 36; // pelegate-protocol: base of the start time in a series name (compact, directory-safe)
const MICROSECONDS_PER_MILLISECOND = 1000; // pelegate-protocol: unit conversion of the notice gap

export type NotifierState = "idle" | "open" | "failing" | "off";

export interface NotifierStats {
  /** Notices appended. */
  written: number;
  /**
   * Changes not announced: dropped while the journal was failing, when the queue was full, or
   * still queued at a close that could not write them. Cumulative for the process; never decreases.
   */
  dropped: number;
  /** Failure events: an open, an append or a rotation that could not complete. */
  failures: number;
  /** Segments started after the first. */
  rotations: number;
  state: NotifierState;
}

export interface JournalNotifier extends MailboxChangeSink {
  /** Appends every queued notice now, on the caller's stack. For a clean shutdown, a bench and tests; never throws. */
  flush(): void;
  /**
   * Cleanly ends the series: closes it and releases its lock. Its registry record is removed, unless
   * notices were dropped within journal.registryStaleMs: then the record is rewritten with `closedAt`
   * and kept, so the owner attributes the misses to the drops (#271). Idempotent; never throws.
   */
  close(): void;
  stats(): NotifierStats;
}

/** This host's identity as the composition root resolved it (`adapters/host-identity.ts`). */
export type HostResolution =
  | { ok: true; hostId: string; hostname: string }
  | { ok: false; message: string };

export interface JournalNotifierOptions {
  /** The data root: the journal is `<dataRoot>/journal` and the locks `<dataRoot>/locks`. */
  dataRoot: string;
  /** Read on every announce, so a refreshed snapshot (a child's owner snapshot) takes effect. */
  settings: () => Settings;
  clock: Clock;
  logger?: Logger;
  /** Resolved on the first open and again after a failure, until it succeeds. */
  host: () => HostResolution;
  /** A fresh UUID: this process's run id on the series lock, the migration and the registry. */
  runId: () => string;
  pid: number;
  sessionId?: string;
  /** The pelegate build version, recorded on the registry record. */
  version: string;
  fs?: JournalFs;
  /**
   * Runs `fn` later, off the store write's call stack: it drains the announce queue. Default
   * `setImmediate`, so the drain runs on the next turn after the write's I/O callbacks. Tests and the
   * bench inject a deterministic one.
   */
  schedule?: (fn: () => void) => void;
  /** Monotonic milliseconds, for the rename-to-notice gap. Default `performance.now`. */
  monotonicNow?: () => number;
  /** Test seams: the migration lock and the series lock. */
  migrationLock?: (hostId: string) => MigrationLock;
  claimSeriesLock?: (path: string, owner: { runId: string; hostId: string }) => () => void;
  newSeriesId?: () => string;
}

/**
 * The data root's locks directory, where each writer holds its series lock: the one place the
 * notifier and the owner's shadow (which proves a writer dead by that lock, #291) both take it from.
 */
export function journalLocksDir(dataRoot: string): string {
  return join(dataRoot, LOCKS_DIR);
}

export { journalSeriesLockPath } from "./journal-lock.ts";

/** A change with the wall-clock time it was announced at. */
interface Queued {
  change: MailboxChange;
  at: number;
}

/** What a registry record names: an open series, or one abandoned after a failure. */
interface RecordIdentity {
  hostId: string;
  hostname: string;
  runId: string;
  series: string;
  registryPath: string;
}

interface Open extends RecordIdentity {
  writer: SeriesWriter;
  releaseLock: () => void;
  timer: TimerHandle | undefined;
  segment: number;
  /** The prompt write of the first drop was tried; a failed one is left to the refresh timer. */
  dropsPublished: boolean;
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function createJournalNotifier(options: JournalNotifierOptions): JournalNotifier {
  return new Notifier(options);
}

/**
 * What a composition root builds once per process: the notifier every store it builds shares, the
 * one follower that reads the journal for every consumer in the process, and this host's identifier
 * for the owner's shadow reader, resolved once through the same injected resolver (`store/` cannot
 * import the host-identity adapter).
 */
export interface ProcessJournal {
  notices: JournalNotifier;
  /** The process's journal reader (store/journal-follower.ts); it reads nothing until polled. */
  follower: JournalFollower;
  /** The host identifier, or undefined when it cannot be resolved (the notifier then reports it). */
  hostId(): string | undefined;
  /** Where the notifier holds its series locks (journalLocksDir), for the owner's shadow. */
  locksDir: string;
  /**
   * One pass of dead-series removal (store/journal-sweep.ts, #256), run by the retention lifecycle.
   * Removes nothing while the host identifier cannot be resolved, since then no series is this host's.
   */
  sweep(signal?: AbortSignal): Promise<JournalSweepReport>;
  close(): void;
}

export function createProcessJournal(options: JournalNotifierOptions): ProcessJournal {
  let resolved: HostResolution | undefined;
  const host = (): HostResolution => {
    if (resolved?.ok) return resolved;
    const next = options.host();
    if (next.ok) resolved = next;
    return next;
  };
  const notices = new Notifier({ ...options, host });
  const follower = createJournalFollower({
    journalDir: join(options.dataRoot, JOURNAL_DIR),
    settings: options.settings,
    clock: options.clock,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.fs ? { fs: options.fs } : {}),
  });
  return {
    notices,
    follower,
    locksDir: journalLocksDir(options.dataRoot),
    hostId: () => {
      const result = host();
      return result.ok ? result.hostId : undefined;
    },
    sweep: async (signal) => {
      const result = host();
      if (!result.ok) return emptySweepReport();
      const locksDir = journalLocksDir(options.dataRoot);
      return sweepJournal(
        {
          journalDir: join(options.dataRoot, JOURNAL_DIR),
          hostId: result.hostId,
          settings: options.settings,
          clock: options.clock,
          ...(options.logger ? { logger: options.logger } : {}),
          runId: options.runId,
          locks: nodeSeriesLocks(locksDir, result.hostId),
        },
        signal,
      );
    },
    close: () => {
      follower.close();
      notices.close();
    },
  };
}

class Notifier implements JournalNotifier {
  readonly #o: JournalNotifierOptions;
  readonly #fs: JournalFs;
  readonly #mono: () => number;
  readonly #journalDir: string;
  readonly #locksDir: string;
  #open: Open | undefined;
  #host: { hostId: string; hostname: string } | undefined;
  #failedAt: number | undefined;
  /** One issue per failure episode: set when raised, cleared when a notice is written again. */
  #issued = false;
  /** Registry records of abandoned series whose removal failed; retried at recovery. */
  #pendingRemoval: string[] = [];
  /** Records of failed series, kept as `failing` until recovery or close. */
  #failedRecords: RecordIdentity[] = [];
  /** Refreshes the failed records while `failing`, across failed retries; stopped at recovery and close (#303). */
  #failedTimer: TimerHandle | undefined;
  #closed = false;
  /** Announced and not yet appended, oldest first: one FIFO, so per-mailbox order is announce order. */
  #queue: Queued[] = [];
  #drainScheduled = false;
  /** The queue-full warning is raised once; it resets when a drain empties the queue. */
  #queueFullIssued = false;
  readonly #schedule: (fn: () => void) => void;
  #written = 0;
  #dropped = 0;
  #failures = 0;
  #rotations = 0;
  /** Monotonic time of the last dropped notice, for the close-time evidence window. */
  #lastDropAt: number | undefined;
  /** The drop count on the last registry record written, so the first drop is published promptly. */
  #dropsOnRecord = 0;

  constructor(options: JournalNotifierOptions) {
    this.#o = options;
    this.#fs = options.fs ?? nodeJournalFs;
    this.#mono = options.monotonicNow ?? (() => performance.now());
    this.#schedule = options.schedule ?? ((fn) => void setImmediate(fn));
    this.#journalDir = join(options.dataRoot, JOURNAL_DIR);
    this.#locksDir = journalLocksDir(options.dataRoot);
  }

  /**
   * Only enqueues: no file-system call and no series open on the caller's stack, so the store write
   * pays nothing journal-related. The drain runs on a later turn (`schedule`).
   */
  announce(change: MailboxChange): void {
    try {
      if (this.#closed) return;
      const { journal } = this.#o.settings();
      // TODO(#320): scan mode, which writes no journal, is a transition escape hatch.
      if (journal.mode === "scan") return;
      if (!MAILBOX_DIR_PATTERN.test(basename(change.mailbox))) return;
      if (this.#queue.length >= journal.queueMaxNotices) {
        this.#drop(1);
        this.#raiseQueueFull(journal.queueMaxNotices);
        return;
      }
      this.#queue.push({ change, at: this.#o.clock.now() });
      if (!this.#drainScheduled) {
        this.#drainScheduled = true;
        this.#schedule(() => {
          this.#drainScheduled = false;
          this.flush();
        });
      }
    } catch (error) {
      // A defect in the journal must never reach the store write that called it.
      this.#failures++;
      this.#raise(
        `journal notice write failed (${message(error)}); sessions fall back to the reconcile scan within journal.reconcileMs; report this defect, or set journal.mode to scan`,
      );
    }
  }

  flush(): void {
    const batch = this.#queue;
    this.#queue = [];
    const writtenBefore = this.#written;
    for (const entry of batch) {
      try {
        this.#announce(entry);
      } catch (error) {
        this.#failures++;
        this.#raise(
          `journal notice write failed (${message(error)}); sessions fall back to the reconcile scan within journal.reconcileMs; report this defect, or set journal.mode to scan`,
        );
      }
    }
    // A queue-full episode ends with a drain that wrote notices; one that wrote nothing (a failing journal) does not.
    if (this.#written > writtenBefore) this.#queueFullIssued = false;
    this.#publishDrops();
  }

  #drop(count: number): void {
    this.#dropped += count;
    this.#lastDropAt = this.#mono();
  }

  /**
   * The first drop a healthy series' record does not show yet is written at once, not at the next
   * refresh (#271): the owner settles a miss journal.noticeGraceMs after its walk saw the change,
   * usually long before a refresh. Once the record shows a drop, the refresh keeps the count. One
   * attempt per series, so an unwritable registry costs one write, not one per drain.
   */
  #publishDrops(): void {
    const open = this.#open;
    if (!open || this.#closed || open.dropsPublished) return;
    if (this.#dropsOnRecord > 0 || this.#dropped === 0) return;
    open.dropsPublished = true;
    this.#writeRegistry(open, false);
  }

  /**
   * Whether a drop is recent enough that a miss it caused may still be unsettled by an owner: within
   * journal.registryStaleMs, the age at which the owner stops reading the record anyway. A monotonic
   * source that went back counts as recent, the side that keeps the evidence.
   */
  #dropsRecent(): boolean {
    if (this.#lastDropAt === undefined) return false;
    const elapsed = this.#mono() - this.#lastDropAt;
    return elapsed < 0 || elapsed < this.#o.settings().journal.registryStaleMs;
  }

  #raiseQueueFull(max: number): void {
    if (this.#queueFullIssued) return;
    this.#queueFullIssued = true;
    try {
      this.#o.logger?.warn(
        `journal queue is full (${max} notices): new notices are dropped until it drains and sessions fall back to the reconcile scan within journal.reconcileMs; raise journal.queueMaxNotices if bursts of writes are expected, or set journal.mode to scan`,
      );
    } catch {}
  }

  /** Whether an announce now would be dropped without touching the disk: inside the retry window. */
  #inRetryWindow(): boolean {
    if (this.#open || this.#failedAt === undefined) return false;
    const elapsed = this.#mono() - this.#failedAt;
    return elapsed >= 0 && elapsed < this.#o.settings().journal.retryMs;
  }

  stats(): NotifierStats {
    return {
      written: this.#written,
      dropped: this.#dropped,
      failures: this.#failures,
      rotations: this.#rotations,
      state: this.#state(),
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closeQueue();
    this.#closed = true;
    const evidence = this.#dropsRecent();
    const open = this.#open;
    this.#open = undefined;
    if (open) this.#teardown(open, evidence ? "evidence" : "clean");
    if (evidence) this.#keepFailedRecords();
    else this.#removeFailedRecords();
  }

  /** Flushes the queue when the journal is healthy; otherwise drops it, counted and logged once. */
  #closeQueue(): void {
    const pending = this.#queue.length;
    if (pending === 0) return;
    if (!this.#inRetryWindow() && this.#o.settings().journal.mode !== "scan") {
      this.flush();
      return;
    }
    this.#queue = [];
    this.#drop(pending);
    // An episode that already warned (queue full, or a failure issue) is not warned about twice.
    const text = `journal closed with ${pending} pending notices that could not be written (the journal is failing or off): they are dropped and sessions fall back to the reconcile scan within journal.reconcileMs`;
    try {
      if (this.#issued || this.#queueFullIssued) this.#o.logger?.info(text);
      else this.#o.logger?.warn(text);
    } catch {}
  }

  #state(): NotifierState {
    if (this.#closed || this.#o.settings().journal.mode === "scan") return "off";
    if (this.#open) return "open";
    return this.#failedAt === undefined ? "idle" : "failing";
  }

  #announce({ change, at }: Queued, retried = false): void {
    if (this.#closed) return;
    const { journal } = this.#o.settings();
    if (journal.mode === "scan") return;
    const mailbox = basename(change.mailbox);
    if (!MAILBOX_DIR_PATTERN.test(mailbox)) return;
    if (!this.#open) {
      // Monotonic, so a wall-clock step back cannot hold the journal in `failing`; a negative
      // elapsed time (a source that went back anyway) counts as the window having passed.
      const elapsed = this.#mono() - (this.#failedAt ?? Number.NEGATIVE_INFINITY);
      if (this.#failedAt !== undefined && elapsed >= 0 && elapsed < journal.retryMs) {
        this.#drop(1);
        return;
      }
      if (!this.#openSeries()) {
        this.#drop(1);
        return;
      }
    }
    const open = this.#open!;
    const notice: Notice = {
      kind: change.kind,
      mailbox,
      ...(change.recordKind === undefined ? {} : { recordKind: change.recordKind }),
      ...(change.seq === undefined ? {} : { seq: change.seq }),
      ...(change.scopeId === undefined ? {} : { scope: scopeDigest(change.scopeId) }),
      at,
      ...(change.durableAt === undefined
        ? {}
        : {
            gapUs: Math.max(
              0,
              Math.round((this.#mono() - change.durableAt) * MICROSECONDS_PER_MILLISECOND),
            ),
          }),
    };
    try {
      open.writer.append(encodeNotice(notice));
    } catch (error) {
      // A rotation found the series removed under it (design section 7.4): end it and append this
      // notice to a new series, once; a second failure is an ordinary one.
      if (error instanceof JournalError && error.code === "series-removed" && !retried) {
        this.#replaceRemoved(open);
        this.#announce({ change, at }, true);
        return;
      }
      this.#drop(1);
      this.#fail(
        `journal notice write failed (${message(error)}); sessions fall back to the reconcile scan within journal.reconcileMs; free space under the data root or set journal.mode to scan`,
      );
      return;
    }
    this.#written++;
    this.#issued = false;
    if (open.writer.segment !== open.segment) {
      this.#rotations += open.writer.segment - open.segment;
      open.segment = open.writer.segment;
    }
  }

  /** Opens a new series; false (and `failing`) when any step cannot complete. */
  #openSeries(): boolean {
    this.#retryPendingRemovals();
    const resolved = this.#host ? { ok: true as const, ...this.#host } : this.#o.host();
    if (!resolved.ok) {
      this.#fail(
        `journal unavailable (${resolved.message}); no notices are written and sessions fall back to the reconcile scan within journal.reconcileMs; fix the host identifier or set journal.mode to scan`,
      );
      return false;
    }
    this.#host = { hostId: resolved.hostId, hostname: resolved.hostname };
    const { hostId, hostname } = resolved;
    const settings = this.#o.settings();
    const runId = this.#o.runId();
    const migration = migrate({
      journalDir: this.#journalDir,
      hostId,
      runId,
      lock: this.#o.migrationLock
        ? this.#o.migrationLock(hostId)
        : createMigrationLock({
            locksDir: this.#locksDir,
            hostId,
            ticketWaitMs: settings.lock.assignmentWaitMs,
          }),
      fs: this.#fs,
    });
    if (migration.status !== "ready") {
      this.#fail(
        `journal unavailable (${migration.cause}); no notices are written and sessions fall back to the reconcile scan within journal.reconcileMs; ${migration.action}; this session retries after journal.retryMs, or set journal.mode to scan to stop the attempts`,
      );
      return false;
    }
    const series = this.#o.newSeriesId?.() ?? this.#newSeriesId();
    let releaseLock: (() => void) | undefined;
    let writer: SeriesWriter | undefined;
    const registryPath = join(this.#journalDir, REGISTRY_DIR, hostId, `${series}.json`);
    const seriesDir = join(this.#journalDir, migration.epoch, hostId, series);
    try {
      const lockPath = journalSeriesLockPath(this.#locksDir, hostId, series);
      const owner = { runId, hostId };
      releaseLock = this.#o.claimSeriesLock
        ? this.#o.claimSeriesLock(lockPath, owner)
        : claimProcessLock(lockPath, {
            name: "journal series lock",
            occupiedMessage: `The journal series ${series} is held by another process`,
            owner,
          });
      writer = SeriesWriter.open({
        dir: seriesDir,
        epoch: migration.epoch,
        host: hostId,
        series,
        limits: {
          frameMaxBytes: settings.journal.frameMaxBytes,
          segmentMaxBytes: settings.journal.segmentMaxBytes,
          retainedSegments: settings.journal.retainedSegments,
          appendAttempts: settings.journal.appendAttempts,
        },
        fs: this.#fs,
        rotationRetryMs: settings.journal.retryMs,
        monotonicNow: this.#mono,
        onIssue: (text) => {
          this.#failures++;
          this.#raise(text);
        },
      });
      this.#fs.mkdir(join(this.#journalDir, REGISTRY_DIR, hostId));
      const open: Open = {
        writer,
        hostId,
        hostname,
        runId,
        series,
        registryPath,
        releaseLock,
        timer: undefined,
        segment: writer.segment,
        dropsPublished: false,
      };
      this.#open = open;
      this.#writeRegistry(open, true);
      open.timer = this.#o.clock.setInterval(
        () => this.#refresh(),
        settings.journal.registryRefreshMs,
      );
      this.#failedAt = undefined;
      this.#removeFailedRecords();
      return true;
    } catch (error) {
      this.#open = undefined;
      try {
        writer?.close();
      } catch {}
      try {
        releaseLock?.();
      } catch {}
      this.#removeRegistry(registryPath);
      this.#removeSeriesDir(seriesDir, series);
      this.#fail(
        `journal unavailable (${message(error)}); no notices are written and sessions fall back to the reconcile scan within journal.reconcileMs; check the permissions and free space of the data root, or set journal.mode to scan; this session retries after journal.retryMs`,
      );
      return false;
    }
  }

  /**
   * Removes the directory of a series whose open failed, so each retry window leaves nothing behind.
   * Only a directory this attempt made: the series id is fresh and random, and the path must end in it.
   */
  #removeSeriesDir(dir: string, series: string): void {
    if (basename(dir) !== series) return;
    try {
      this.#fs.removeDir(dir);
    } catch {
      // best effort: an empty or header-only directory is harmless to readers
    }
  }

  #newSeriesId(): string {
    const id = `${this.#o.clock.now().toString(SERIES_TIME_RADIX)}-${this.#o.pid}-${randomBytes(SERIES_RANDOM_BYTES).toString("hex")}`;
    if (!isIdentifier(id))
      throw new Error(`generated series name ${id} is not a usable directory name`);
    return id;
  }

  #writeRegistry(open: RecordIdentity, strict: boolean, closedAt?: number): void {
    const stats = this.stats();
    const record = {
      series: open.series,
      hostId: open.hostId,
      hostname: open.hostname,
      runId: open.runId,
      pid: this.#o.pid,
      ...(this.#o.sessionId === undefined ? {} : { sessionId: this.#o.sessionId }),
      version: this.#o.version,
      refreshedAt: this.#o.clock.now(),
      // A closed writer's record: evidence of its drops, not presence (design section 7.2).
      ...(closedAt === undefined ? {} : { closedAt }),
      stats,
    };
    try {
      this.#fs.writeFileAtomic(open.registryPath, new TextEncoder().encode(JSON.stringify(record)));
      this.#dropsOnRecord = stats.dropped;
    } catch (error) {
      if (strict) throw error;
      this.#failures++;
      this.#raise(
        `journal presence record could not be refreshed (${message(error)}); other sessions may count this one as gone and fall back to the reconcile scan within journal.reconcileMs; check the permissions and free space of the data root, or set journal.mode to scan`,
      );
    }
  }

  #refresh(): void {
    try {
      const open = this.#open;
      if (!open || this.#closed) return;
      if (this.#seriesRemoved(open)) return;
      this.#writeRegistry(open, false);
    } catch {
      // a timer callback must not throw
    }
  }

  /**
   * Design section 7.4 (#256): a series whose segment path is gone or names another file was removed
   * under this writer (by the retention sweep, which judged it dead, or by forget-host), so its
   * notices land in an unlinked file no reader lists. The series is closed as on a clean close (lock
   * released, registry record removed, not rewritten) and the next notice opens a new one. Notices
   * appended between the removal and this check reach no reader and raise no reason to reconcile:
   * only the periodic reconcile scan covers them, within journal.reconcileMs. A check that fails
   * for another reason keeps the series: only "not found" or another file is proof.
   */
  #seriesRemoved(open: Open): boolean {
    let intact: boolean;
    try {
      intact = open.writer.intact();
    } catch {
      return false;
    }
    if (intact) return false;
    this.#replaceRemoved(open);
    return true;
  }

  /** Ends a series removed under this writer, as on a clean close; the next notice opens a new one. */
  #replaceRemoved(open: Open): void {
    this.#open = undefined;
    this.#teardown(open, "clean");
    try {
      this.#o.logger?.warn(
        `journal series ${open.hostId}/${open.series} was removed while this session wrote to it (a retention sweep judged its writer gone, or forget-host removed the host); a new series opens with the next notice. Notices written to it since the removal reach no reader; the periodic reconcile scan covers them within journal.reconcileMs`,
      );
    } catch {}
  }

  /** Enters `failing`: raises the episode's one issue, abandons the open series and starts the retry window. */
  #fail(text: string): void {
    this.#failures++;
    this.#failedAt = this.#mono();
    this.#raise(text);
    const open = this.#open;
    this.#open = undefined;
    if (open) this.#teardown(open, "failed");
  }

  /** Raises one issue per episode; the next one needs a successful notice in between. */
  #raise(text: string): void {
    if (this.#issued) return;
    this.#issued = true;
    try {
      this.#o.logger?.warn(text);
    } catch {}
  }

  /**
   * Ends a series. A failed one keeps its presence record, written once more with state `failing`
   * and its drops and then refreshed every journal.registryRefreshMs (#303), so the owner's shadow
   * does not blame the miss on an older build; it is removed when a new series opens or the notifier
   * closes. A clean close removes it at once; a close with recent drops (`evidence`) rewrites it
   * with `closedAt` and keeps it (#271), and removes it only when that write fails, so no record of
   * a closed process is left looking like a live writer.
   */
  #teardown(open: Open, end: "failed" | "clean" | "evidence"): void {
    open.timer?.cancel();
    try {
      open.writer.close();
    } catch {}
    try {
      open.releaseLock();
    } catch {}
    if (end === "clean") {
      this.#removeRegistry(open.registryPath);
      return;
    }
    if (end === "evidence") {
      // The retention sweep removes a kept record with its series once it is stale (store/journal-sweep.ts).
      try {
        this.#writeRegistry(open, true, this.#o.clock.now());
      } catch {
        this.#removeRegistry(open.registryPath);
      }
      return;
    }
    this.#failedRecords.push(open);
    // One write at failure time, never raising: the failure is already the episode's issue.
    try {
      this.#writeRegistry(open, true);
    } catch {}
    // Then one write per refresh until recovery or close, so the record stays fresh for the owner's
    // shadow however long the failure lasts (#303). The timer survives failed retries: it is the
    // notifier's, not the series'. A refresh that fails is counted and waits for the next tick.
    try {
      this.#failedTimer ??= this.#o.clock.setInterval(
        () => this.#refreshFailed(),
        this.#o.settings().journal.registryRefreshMs,
      );
    } catch {}
  }

  #refreshFailed(): void {
    try {
      if (this.#closed) return;
      // Non-strict: a failed write counts a failure; its issue is the episode's one, already raised.
      for (const record of this.#failedRecords) this.#writeRegistry(record, false);
    } catch {
      // a timer callback must not throw
    }
  }

  #stopFailedRefresh(): void {
    const timer = this.#failedTimer;
    this.#failedTimer = undefined;
    try {
      timer?.cancel();
    } catch {}
  }

  #removeFailedRecords(): void {
    this.#stopFailedRefresh();
    const records = this.#failedRecords;
    this.#failedRecords = [];
    for (const record of records) this.#removeRegistry(record.registryPath);
  }

  /**
   * At a close with recent drops: each failed series' record is rewritten with `closedAt` and kept
   * (one write in place of the unlink a clean close makes). When the write fails the record is left
   * as the failure wrote it, marked `failing` with its drops, which is still evidence.
   */
  #keepFailedRecords(): void {
    // The retention sweep removes these kept records with their series once stale (store/journal-sweep.ts).
    this.#stopFailedRefresh();
    const records = this.#failedRecords;
    this.#failedRecords = [];
    for (const record of records) {
      try {
        this.#writeRegistry(record, true, this.#o.clock.now());
      } catch {}
    }
  }

  /** Best effort: a record that cannot be removed now is retried at the next open. */
  #removeRegistry(path: string): void {
    try {
      this.#fs.unlink(path);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "ENOENT") return;
      this.#pendingRemoval.push(path);
    }
  }

  #retryPendingRemovals(): void {
    const pending = this.#pendingRemoval;
    this.#pendingRemoval = [];
    for (const path of pending) this.#removeRegistry(path);
  }
}
