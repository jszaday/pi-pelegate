// The owner-side shadow comparison of the change journal (docs/design-mailbox-journal.md sections
// 7.2, 12.9 and 13 slices 6 and 6b). It subscribes to the process's journal follower
// (store/journal-follower.ts), which reads the journal, and compares what the notices named (a
// mailbox and a notice kind) with what the owner's own walk found changed (a mailbox and a class of
// change, #289), counting agreement. Nothing acts on a notice, so discovery is exactly what it was
// without it.
//
// Decisions:
// - Inert when the follower reports the journal inactive (journal.mode "scan", or the marker absent,
//   unreadable, not ready or of another major): it compares and writes nothing then, so a scan-mode
//   tree never grows journal files.
// - A gap or an epoch change the follower reports is counted. No reconcile action follows:
//   discovery is untouched in shadow mode. Which series are read from byte 0, how a damaged series
//   is set aside and when a torn tail counts as completed are the follower's decisions.
// - A walk change is one class of change in one mailbox (ContentChange: state, processed marks, a
//   record added to or gone from kind directory K, or other), and only a notice whose kind could
//   have made it explains it (#289): state by state, processed by processed, a record in K by a
//   record notice for K, a record gone from K by a deleted notice for K. A reset, removed or
//   unknown notice (an unknown kind means "re-read") explains every class, and an `other` change
//   (one the walk cannot classify) is explained by any notice but uses none up, so the walk's later,
//   classified report of the same write still finds its notice; a notice that only explained
//   `other` changes is suppressed as a trailer at settle time, never counted notice-only.
//   So the owner's own processed notice no longer hides the record an older-build child added, yet
//   the owner's own writes stay announced by its own series.
// - A walk change with no notice explaining it within journal.noticeGraceMs is "unannounced"
//   (a writer without the hook, e.g. an older build) only when no live series' registry reports
//   drops and no gap was seen since the window opened; otherwise it is "unattributed", because a
//   dropped or lost notice explains it (plan revision, item 3). A registry that ever reported drops
//   keeps every later miss unattributed while that series is live: the safe side of an accusation.
//   A writer that closes within journal.registryStaleMs of a drop keeps its record, marked
//   `closedAt` and refreshed at close, so its drops still explain misses settled after it exited
//   (#271). A writer killed outright records nothing, so a fresh record of this host whose writer
//   is proven dead explains misses too, on the same safe side (#291). The proof is the series lock
//   the writer holds for its life, not the record's pid: the lock must name the record's run and
//   pid, and the lock code must judge its owner gone here (pid plus Linux boot id and start ticks,
//   so a reused pid is not the writer; without a birth record, as on macOS, a live pid proves
//   nothing). Anything unproven is no death. A record refreshed after its writer was proven dead
//   refutes the proof (a live writer in another PID namespace, #40) and is never trusted again, so
//   a wrong proof hides misses only until that writer's next refresh (one journal.registryRefreshMs
//   when its timer runs on time, at most journal.registryStaleMs), once per series it opens.
//   TODO(#315): another host's writer is never proven dead here, so its lost queue still counts as
//   unannounced; a fresh foreign record explaining misses would let any live remote writer hide an
//   older build for as long as it runs (design section 13, slice 6a).
// - A notice no walk change claimed within the grace window, and that trails no change the walk saw
//   in its mailbox, counts as noticeOnly once per mailbox and notice kind (harmless: a notice is a
//   hint). Notices of other sessions on a shared data root are counted the same way.
// - The follower coalesces a poll's notices by mailbox and keeps each notice's kind, so every
//   notice is still compared one by one, by the change class it could have made.
// - Comparing never throws into the caller: every entry point is wrapped, and a repeated failure is
//   logged once per distinct message.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Clock } from "../ports/runtime.ts";
import type { Logger } from "../ports/runtime.ts";
import type { JournalBatch, JournalFollower } from "../ports/journal-follower.ts";
import type { JournalShadow, ObservedChange, ShadowStats } from "../ports/journal-shadow.ts";
import type { ContentChange } from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import { isHostId, isIdentifier } from "../journal/format.ts";
import { isNotFound, nodeJournalFs, type JournalFs } from "../journal/fs.ts";
import { createJournalFollower } from "./journal-follower.ts";
import { journalSeriesLockPath } from "./journal-notifier.ts";
import { readJournalLockStatus } from "./lock.ts";
import { pruneStatsFiles } from "./journal-stats.ts";

export interface JournalShadowOptions {
  /** The journal directory, `<dataRoot>/journal`. */
  journalDir: string;
  /** This host's identifier; it names the stats directory, and only its writers can be proven dead. */
  hostId: string;
  /**
   * The data root's locks directory, `<dataRoot>/locks`, where each writer holds its series lock
   * (store/journal-notifier.ts): the proof that a writer of this host is dead.
   */
  locksDir: string;
  settings: () => Settings;
  clock: Clock;
  logger?: Logger;
  fs?: JournalFs;
  /**
   * The process's journal follower (ProcessJournal.follower), which the shadow subscribes to and
   * polls. Absent: the shadow builds a private one over `journalDir` and `fs`, and closes it at close.
   */
  follower?: JournalFollower;
}

/** Upper bounds, in microseconds, of the rename-to-notice gap histogram; one more bucket holds the rest. */
export const GAP_BUCKET_BOUNDS_US: readonly number[] = [100, 1000, 10000, 100000, 1000000]; // pelegate-protocol: histogram bucket bounds for the rename-to-notice gap, microseconds
const STATS_DIR = "stats"; // pelegate-protocol: the shadow stats directory directly under the journal directory
const REGISTRY_DIR = "registry"; // pelegate-protocol: the presence registry directory directly under the journal directory
const STATS_VERSION = 1; // pelegate-protocol: version of the shadow stats file
const ID_BYTES = 4; // pelegate-protocol: random bytes of a stats file id
/** A death proof a later refresh of the same record contradicted. */
const REFUTED = "refuted";
/** The fields of a presence record the shadow reads (store/journal-notifier.ts writes them). */
type RegistryRecord = {
  series?: unknown;
  runId?: unknown;
  pid?: unknown;
  refreshedAt?: unknown;
  stats?: { dropped?: unknown; state?: unknown };
};
/** A walk change the walk cannot classify: any notice explains it, and it uses none up. */
const OTHER: ContentChange = "other";
/** Notice kinds that explain only some walk changes; any other kind explains every one. */
const SPECIFIC_NOTICES: ReadonlySet<string> = new Set([
  "created",
  "state",
  "record",
  "processed",
  "deleted",
]);

/**
 * Whether a notice (its kind, with `:<recordKind>` when it carries one) could have been written for
 * a walk change. A notice of a kind outside SPECIFIC_NOTICES (reset, removed, unknown, a later
 * minor's kind) explains every change; an `other` change, or one this build does not know, is
 * explained by every notice.
 */
export function explains(notice: string, change: string): boolean {
  const colon = notice.indexOf(":");
  const kind = colon < 0 ? notice : notice.slice(0, colon);
  if (!SPECIFIC_NOTICES.has(kind)) return true;
  if (change === "state" || change === "processed") return kind === change;
  const at = change.indexOf(":");
  const changeKind = at < 0 ? change : change.slice(0, at);
  if (changeKind !== "record" && changeKind !== "deleted") return true;
  // A record or deleted notice without a recordKind names no directory: it explains any.
  return kind === changeKind && (colon < 0 || notice.slice(colon + 1) === change.slice(at + 1));
}

export function createJournalShadow(options: JournalShadowOptions): JournalShadow {
  return new Shadow(options);
}

class Shadow implements JournalShadow {
  readonly #o: JournalShadowOptions;
  readonly #fs: JournalFs;
  readonly #id: string;
  readonly #startedAt: number;
  readonly #follower: JournalFollower;
  /** The follower was built here, so the shadow closes it. */
  readonly #ownsFollower: boolean;
  #unsubscribe: () => void = () => undefined;
  /** Walk changes waiting for a notice, by mailbox and change: when first observed. */
  readonly #pending = new Map<string, Map<string, number>>();
  /** Notices no walk change claimed yet, by mailbox and notice kind: the first one's arrival. */
  readonly #unclaimed = new Map<string, Map<string, number>>();
  /** When the walk last reported each mailbox, so a trailing notice of a coalesced change is not "notice only". */
  readonly #observed = new Map<string, number>();
  readonly #counts = {
    matched: 0,
    unannounced: 0,
    unattributed: 0,
    noticeOnly: 0,
    gaps: 0,
    tornCompleted: 0,
    seriesSeen: 0,
    seriesCreated: 0,
    seriesRemoved: 0,
  };
  readonly #histogram: number[];
  #lastGapAt: number | undefined;
  #everActive = false;
  #closed = false;
  #timers: { cancel(): void }[] = [];
  #reported = new Set<string>();
  #warnedUnannounced = false;
  #statsPruned = false;
  /**
   * Registry records whose writer was proven dead, by `<host>/<file>`: the refresh time the record
   * showed then, or REFUTED once it was refreshed after that. One entry per writer of this host found
   * dead while some miss settled, for the shadow's life.
   */
  readonly #deaths = new Map<string, number | typeof REFUTED>();

  constructor(o: JournalShadowOptions) {
    this.#o = o;
    this.#fs = o.fs ?? nodeJournalFs;
    this.#startedAt = o.clock.now();
    this.#id = `${this.#startedAt}-${randomBytes(ID_BYTES).toString("hex")}`;
    this.#histogram = Array.from({ length: GAP_BUCKET_BOUNDS_US.length + 1 }, () => 0);
    this.#ownsFollower = o.follower === undefined;
    this.#follower =
      o.follower ??
      createJournalFollower({
        journalDir: o.journalDir,
        settings: o.settings,
        clock: o.clock,
        ...(o.logger ? { logger: o.logger } : {}),
        ...(o.fs ? { fs: o.fs } : {}),
      });
    this.#guard("start", () => {
      this.#unsubscribe = this.#follower.subscribe((batch) => this.#receive(batch));
      const j = o.settings().journal;
      this.#timers.push(o.clock.setInterval(() => this.poll(), j.noticeGraceMs));
      this.#timers.push(o.clock.setInterval(() => this.#writeStats(), j.registryRefreshMs));
    });
  }

  observe(changed: readonly ObservedChange[]): void {
    if (this.#closed) return;
    this.#guard("observe", () => {
      const now = this.#o.clock.now();
      const grace = this.#o.settings().journal.noticeGraceMs;
      for (const { mailbox, changes } of changed) {
        if (changes.length === 0) continue;
        this.#observed.set(mailbox, now);
        const waiting = this.#unclaimed.get(mailbox);
        // Every notice that explains one of these changes is claimed, as one walk change may
        // stand for several writes the walk coalesced. An `other` change claims none: it is
        // explained by any notice, and the walk may report the same write again, classified.
        const claimed = new Set<string>();
        for (const change of changes) {
          let explained = false;
          if (waiting)
            for (const [notice, at] of waiting)
              if (now - at <= grace && explains(notice, change)) {
                if (change !== OTHER) claimed.add(notice);
                explained = true;
              }
          if (explained) {
            this.#counts.matched += 1;
            continue;
          }
          let open = this.#pending.get(mailbox);
          if (!open) this.#pending.set(mailbox, (open = new Map()));
          if (!open.has(change)) open.set(change, now);
        }
        if (waiting) {
          for (const notice of claimed) waiting.delete(notice);
          if (waiting.size === 0) this.#unclaimed.delete(mailbox);
        }
      }
    });
  }

  /** Asks the follower to read; the batch it delivers is compared and settled in #receive. */
  poll(): void {
    if (this.#closed) return;
    this.#guard("poll", () => this.#follower.poll());
  }

  stats(): ShadowStats {
    return {
      ...this.#counts,
      pending: [...this.#pending.values()].reduce((sum, open) => sum + open.size, 0),
      gapHistogram: { boundsUs: GAP_BUCKET_BOUNDS_US, counts: [...this.#histogram] },
    };
  }

  close(): void {
    if (this.#closed) return;
    this.poll();
    this.#closed = true;
    for (const timer of this.#timers) this.#guard("timer", () => timer.cancel());
    this.#timers = [];
    this.#guard("unsubscribe", () => this.#unsubscribe());
    if (this.#ownsFollower) this.#guard("follower", () => this.#follower.close());
    this.#writeStats();
    this.#guard("summary", () =>
      this.#o.logger?.info("journal shadow: summary at close", { ...this.stats() }),
    );
  }

  // -- receiving ----------------------------------------------------------------------------

  /**
   * One batch from the follower, from this shadow's poll or another caller's: count it, then settle
   * the comparisons whose grace window ended. A poll that failed part-way is counted but not
   * settled, as when the shadow read the journal itself.
   */
  #receive(batch: JournalBatch): void {
    if (this.#closed) return;
    this.#guard("poll", () => {
      if (!batch.active) this.#goInert();
      else {
        this.#everActive = true;
        const now = batch.at;
        this.#counts.seriesSeen += batch.series.found;
        this.#counts.seriesCreated += batch.series.created;
        this.#counts.tornCompleted += batch.series.tornCompleted;
        for (const reason of batch.reconcile) {
          if (reason.kind === "gap" || reason.kind === "epoch") this.#countGap(now);
          else if (reason.kind === "vanished") this.#counts.seriesRemoved += 1;
        }
        for (const changed of batch.changed) {
          for (const gapUs of changed.gapsUs) this.#bucket(gapUs);
          for (const kind of changed.kinds) this.#notice(changed.mailbox, kind, now);
        }
      }
      if (batch.complete) this.#settle();
    });
  }

  #goInert(): void {
    // A change waiting for a notice has nothing to be compared with: forget it, count nothing.
    this.#pending.clear();
    this.#unclaimed.clear();
  }

  /**
   * One notice: it settles every waiting change of its mailbox it explains, and waits itself unless
   * one of them was a specific change. Settling only `other` changes does not use it up (see observe).
   */
  #notice(mailbox: string, kind: string, now: number): void {
    const open = this.#pending.get(mailbox);
    let claimed = false;
    if (open) {
      for (const change of open.keys())
        if (explains(kind, change)) {
          open.delete(change);
          this.#counts.matched += 1;
          if (change !== OTHER) claimed = true;
        }
      if (open.size === 0) this.#pending.delete(mailbox);
    }
    if (claimed) return;
    let waiting = this.#unclaimed.get(mailbox);
    if (!waiting) this.#unclaimed.set(mailbox, (waiting = new Map()));
    if (!waiting.has(kind)) waiting.set(kind, now);
  }

  #bucket(gapUs: number): void {
    const at = GAP_BUCKET_BOUNDS_US.findIndex((bound) => gapUs <= bound);
    this.#histogram[at < 0 ? GAP_BUCKET_BOUNDS_US.length : at]! += 1;
  }

  #countGap(now: number): void {
    this.#counts.gaps += 1;
    this.#lastGapAt = now;
  }

  #listNames(dir: string, failed: () => void): string[] {
    try {
      return this.#fs.list(dir);
    } catch (error) {
      if (!isNotFound(error)) {
        failed();
        this.#reportOnce("list", error);
      }
      return [];
    }
  }

  // -- comparing ----------------------------------------------------------------------------

  /** Settles every comparison whose grace window ended. */
  #settle(): void {
    const { noticeGraceMs: grace } = this.#o.settings().journal;
    const now = this.#o.clock.now();
    let registryKnown: boolean | undefined;
    for (const [mailbox, open] of this.#pending) {
      for (const [change, at] of open) {
        if (now - at < grace) continue;
        open.delete(change);
        this.#settleMiss(
          mailbox,
          change,
          at,
          now,
          grace,
          () => (registryKnown ??= this.#registryExplains(now)),
        );
      }
      if (open.size === 0) this.#pending.delete(mailbox);
    }
    for (const [mailbox, waiting] of this.#unclaimed) {
      for (const [notice, at] of waiting) {
        if (now - at < grace) continue;
        waiting.delete(notice);
        const seen = this.#observed.get(mailbox);
        // A trailing notice of a change the walk coalesced with an earlier one is not a miss.
        if (seen !== undefined && Math.abs(seen - at) <= grace) continue;
        this.#counts.noticeOnly += 1;
      }
      if (waiting.size === 0) this.#unclaimed.delete(mailbox);
    }
    for (const [mailbox, at] of this.#observed)
      if (now - at > grace + grace) this.#observed.delete(mailbox);
  }

  /** A walk change whose grace window ended with no notice explaining it. */
  #settleMiss(
    mailbox: string,
    change: string,
    at: number,
    now: number,
    grace: number,
    registryExplains: () => boolean,
  ): void {
    const gapSeen = this.#lastGapAt !== undefined && this.#lastGapAt >= at - grace;
    // A gap already explains the miss, so the registry is read only when none was seen.
    if (gapSeen || registryExplains()) this.#counts.unattributed += 1;
    else {
      this.#counts.unannounced += 1;
      this.#noteUnannounced(mailbox, change);
    }
  }

  #noteUnannounced(mailbox: string, change: string): void {
    if (this.#warnedUnannounced) return;
    this.#warnedUnannounced = true;
    this.#guard("log", () =>
      this.#o.logger?.debug(
        "journal shadow: the walk found a change no notice announced, so a writer on this data root does not announce its writes (an older pelegate build?); notices stay advisory and discovery is unchanged",
        { mailbox, change },
      ),
    );
  }

  /**
   * Whether a fresh registry record explains a miss: it reports dropped notices or a failing
   * writer, or it is this host's and its writer is proven dead (#291). A closed writer's record
   * (`closedAt`) counts too: it is kept, and refreshed at close, only to carry recent drops. The
   * reported drops are read first; a death is proven only when none explains the miss, since the
   * proof costs a lock read per record.
   */
  #registryExplains(now: number): boolean {
    const { registryStaleMs } = this.#o.settings().journal;
    const root = join(this.#o.journalDir, REGISTRY_DIR);
    let incomplete = false;
    const quiet = (): void => void (incomplete = true);
    const unexplained: { host: string; file: string; record: RegistryRecord; at: number }[] = [];
    const listed = new Set<string>();
    for (const host of this.#listNames(root, quiet)) {
      for (const file of this.#listNames(join(root, host), quiet)) {
        listed.add(`${host}/${file}`);
        let value: unknown;
        try {
          value = JSON.parse(
            Buffer.from(this.#fs.readFile(join(root, host, file))).toString("utf8"),
          );
        } catch {
          continue;
        }
        const r = value as RegistryRecord | null;
        if (!r) continue;
        const at =
          typeof r.refreshedAt === "number"
            ? r.refreshedAt
            : typeof r.refreshedAt === "string"
              ? Date.parse(r.refreshedAt)
              : Number.NaN;
        if (!Number.isFinite(at) || now - at > registryStaleMs) continue;
        const dropped = r.stats?.dropped;
        // A writer in state failing explains a miss before it has counted anything.
        if (r.stats?.state === "failing" || (typeof dropped === "number" && dropped > 0))
          return true;
        unexplained.push({ host, file, record: r, at });
      }
    }
    // A record gone from a complete listing needs no memory of its proof.
    if (!incomplete)
      for (const key of this.#deaths.keys()) if (!listed.has(key)) this.#deaths.delete(key);
    return unexplained.some(({ host, file, record, at }) =>
      this.#writerDead(host, file, record, at),
    );
  }

  /**
   * Whether the writer of a fresh registry record is proven dead (#291). The record names its run
   * and pid but carries no process birth, so the proof is the series lock the writer claimed at open
   * and holds for its life: it must be recorded for this host and name the record's run and pid,
   * and the lock code must judge its owner gone here (`readJournalLockStatus`: pid plus Linux boot
   * id and start ticks, so a reused pid is not taken for the writer). Another host's lock is never
   * judged here, and a lock that cannot be verified proves nothing. A record refreshed after its
   * writer was proven dead refutes the proof (a live writer in another PID namespace under this
   * host id, #40): that record is never trusted again, so a wrong proof hides misses only until the
   * writer's next refresh (one journal.registryRefreshMs when its timer runs on time, at most
   * journal.registryStaleMs). Each new series of such a writer gets one such window. Anything
   * unproven is not a death.
   */
  #writerDead(host: string, file: string, r: RegistryRecord, at: number): boolean {
    // The series names the lock's path, so it must be one path segment.
    if (!isIdentifier(r.series)) return false;
    let status: ReturnType<typeof readJournalLockStatus>;
    try {
      status = readJournalLockStatus(
        journalSeriesLockPath(this.#o.locksDir, host, r.series),
        this.#o.hostId,
        "journal series lock",
      );
    } catch {
      // Unreadable or unverifiable (e.g. a live pid with no birth record): no proof.
      return false;
    }
    // `live` is false only for a holder recorded for this host and judged gone here. Host ids may
    // contain `-`, so the lock's name does not settle whose it is: its recorded host must match.
    if (
      status?.live !== false ||
      status.hostId !== host ||
      status.runId !== r.runId ||
      status.claim.pid !== r.pid
    )
      return false;
    const key = `${host}/${file}`;
    const proven = this.#deaths.get(key);
    if (proven !== undefined && proven !== at) {
      this.#deaths.set(key, REFUTED);
      return false;
    }
    this.#deaths.set(key, at);
    return true;
  }

  // -- stats file ---------------------------------------------------------------------------

  #writeStats(): void {
    if (!this.#everActive) return;
    this.#guard("stats", () => {
      const { hostId, journalDir } = this.#o;
      if (!isHostId(hostId)) throw new Error(`host id "${hostId}" is not a valid directory name`);
      const dir = join(journalDir, STATS_DIR, hostId);
      this.#fs.mkdir(dir);
      const body = {
        version: STATS_VERSION,
        host: hostId,
        id: this.#id,
        startedAt: this.#startedAt,
        updatedAt: this.#o.clock.now(),
        stats: this.stats(),
      };
      this.#fs.writeFileAtomic(join(dir, `${this.#id}.json`), Buffer.from(JSON.stringify(body)));
    });
    this.#pruneStats();
  }

  /** Once per shadow, after its first stats write attempt (even a failed one): this host's stale stats files (#270). */
  #pruneStats(): void {
    if (this.#statsPruned) return;
    this.#statsPruned = true;
    this.#guard("stats prune", () => {
      const { hostId, journalDir } = this.#o;
      if (!isHostId(hostId)) return;
      pruneStatsFiles({
        hostDir: join(journalDir, STATS_DIR, hostId),
        hostId,
        ownId: this.#id,
        version: STATS_VERSION,
        now: this.#o.clock.now(),
        retentionMs: this.#o.settings().journal.statsRetentionMs,
      });
    });
  }

  // -- never throw ---------------------------------------------------------------------------

  #guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.#reportOnce(what, error);
    }
  }

  /** One log line per distinct failure, so a broken journal cannot flood the log or the caller. */
  #reportOnce(what: string, error: unknown): void {
    const cause = error instanceof Error ? error.message : String(error);
    const key = `${what}: ${cause}`;
    if (this.#reported.has(key)) return;
    this.#reported.add(key);
    try {
      this.#o.logger?.warn(
        `journal shadow: ${what} failed (${cause}); the shadow comparison is incomplete and discovery is unaffected. Check the journal directory's permissions, or set journal.mode to scan.`,
      );
    } catch {}
  }
}
