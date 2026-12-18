// The owner-side shadow reader of the change journal (docs/design-mailbox-journal.md sections 5.4,
// 5.5, 7.2, 12.9 and 13 slice 6). It reads every series of the journal's current epoch with one
// SeriesReader each and compares the notices with the mailboxes the owner's own walk found changed,
// counting agreement. Nothing acts on a notice, so discovery is exactly what it was without it.
//
// Decisions:
// - Inert when journal.mode is "scan" or the marker is absent, unreadable, not ready or of another
//   major: it reads and writes nothing then, so a scan-mode tree never grows journal files.
// - Series present at the first active poll are read from their recorded end (their history is not
//   news); a series first seen later, or any series when the journal did not exist or the epoch
//   changed, is read from byte 0 of its lowest segment (section 5.4).
// - A gap is counted and the series' cursor restarts at its recorded end. No reconcile action
//   follows: discovery is untouched in shadow mode. A series whose header is wrong (epoch, identity,
//   header, version) is set aside until its segment list changes, so a damaged file is counted once,
//   not once per pass.
// - A walk change with no notice for the same mailbox within journal.noticeGraceMs is "unannounced"
//   (a writer without the hook, e.g. an older build) only when no live series' registry reports
//   drops and no gap was seen since the window opened; otherwise it is "unattributed", because a
//   dropped or lost notice explains it (plan revision, item 3). A registry that ever reported drops
//   keeps every later miss unattributed while that series is live: the safe side of an accusation.
//   A writer that closes within journal.registryStaleMs of a drop keeps its record, marked
//   `closedAt` and refreshed at close, so its drops still explain misses settled after it exited
//   (#271). A writer killed outright records nothing: its last record shows the drops it had
//   published by then, and the notices it still held count as unannounced.
// - A torn tail is "completed" only when bytes beyond the cursor existed before the pass began (so
//   the reader could not consume them) and a later pass moved past them without a torn-tail gap.
//   Bytes a writer appended during a pass are not torn.
// - Notices for mailboxes the walk reported nothing for count as noticeOnly (harmless: a notice is a
//   hint). Notices of other sessions on a shared data root are counted the same way.
// - Reading never throws into the caller: every entry point is wrapped, a repeated failure is logged
//   once per distinct message, and a pass does one listing per host plus the new bytes per series.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Clock } from "../ports/runtime.ts";
import type { Logger } from "../ports/runtime.ts";
import type { JournalShadow, ShadowStats } from "../ports/journal-shadow.ts";
import type { Settings } from "../settings/schema.ts";
import {
  FORMAT_MAJOR,
  isHostId,
  isIdentifier,
  parseSegmentName,
  segmentName,
} from "../journal/format.ts";
import { isNotFound, nodeJournalFs, type JournalFs } from "../journal/fs.ts";
import { markerPath, epochPath } from "../journal/migration.ts";
import { parseNotice } from "../journal/notice.ts";
import { SeriesReader, type Gap } from "../journal/reader.ts";
import { pruneStatsFiles } from "./journal-stats.ts";

export interface JournalShadowOptions {
  /** The journal directory, `<dataRoot>/journal`. */
  journalDir: string;
  /** This host's identifier; it names the stats directory. */
  hostId: string;
  settings: () => Settings;
  clock: Clock;
  logger?: Logger;
  fs?: JournalFs;
}

/** Upper bounds, in microseconds, of the rename-to-notice gap histogram; one more bucket holds the rest. */
export const GAP_BUCKET_BOUNDS_US: readonly number[] = [100, 1000, 10000, 100000, 1000000]; // pelegate-protocol: histogram bucket bounds for the rename-to-notice gap, microseconds
const STATS_DIR = "stats"; // pelegate-protocol: the shadow stats directory directly under the journal directory
const REGISTRY_DIR = "registry"; // pelegate-protocol: the presence registry directory directly under the journal directory
const STATS_VERSION = 1; // pelegate-protocol: version of the shadow stats file
const ID_BYTES = 4; // pelegate-protocol: random bytes of a stats file id
/** Reasons after which a series cannot be read again until its files change. */
const BROKEN = new Set(["epoch", "identity", "header", "version"]);

interface SeriesState {
  reader: SeriesReader;
  dir: string;
  host: string;
  series: string;
  /** A torn tail seen before a pass that could not consume it: where it started. */
  torn?: { segment: number; offset: number };
  /** Set aside after a header-class gap, until the series directory listing differs. */
  broken?: string;
  /** When the series was last seen to have something new (or was found), for retiring quiet ones. */
  growthAt: number;
}

export function createJournalShadow(options: JournalShadowOptions): JournalShadow {
  return new Shadow(options);
}

class Shadow implements JournalShadow {
  readonly #o: JournalShadowOptions;
  readonly #fs: JournalFs;
  readonly #id: string;
  readonly #startedAt: number;
  readonly #series = new Map<string, SeriesState>();
  /** Walk changes waiting for a notice, by mailbox: when first observed. */
  readonly #pending = new Map<string, number>();
  /** Notices no walk change claimed yet, by mailbox: first arrival and count. */
  readonly #unclaimed = new Map<string, { at: number; count: number }>();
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
  #epoch: string | undefined;
  /** The first active poll has run; later series are news. */
  #baselined = false;
  /** An inert poll was seen before the first active one: the journal did not exist when reading began. */
  #sawInert = false;
  #lastGapAt: number | undefined;
  #everActive = false;
  #closed = false;
  #polling = false;
  #timers: { cancel(): void }[] = [];
  #reported = new Set<string>();
  #warnedUnannounced = false;
  #liveCache: { at: number; keys: Set<string> | undefined } | undefined;
  #statsPruned = false;

  constructor(o: JournalShadowOptions) {
    this.#o = o;
    this.#fs = o.fs ?? nodeJournalFs;
    this.#startedAt = o.clock.now();
    this.#id = `${this.#startedAt}-${randomBytes(ID_BYTES).toString("hex")}`;
    this.#histogram = Array.from({ length: GAP_BUCKET_BOUNDS_US.length + 1 }, () => 0);
    this.#guard("start", () => {
      const j = o.settings().journal;
      this.#timers.push(o.clock.setInterval(() => this.poll(), j.noticeGraceMs));
      this.#timers.push(o.clock.setInterval(() => this.#writeStats(), j.registryRefreshMs));
    });
  }

  observe(changedMailboxes: readonly string[]): void {
    if (this.#closed) return;
    this.#guard("observe", () => {
      const now = this.#o.clock.now();
      const grace = this.#o.settings().journal.noticeGraceMs;
      for (const mailbox of changedMailboxes) {
        this.#observed.set(mailbox, now);
        const waiting = this.#unclaimed.get(mailbox);
        if (waiting && now - waiting.at <= grace) {
          this.#unclaimed.delete(mailbox);
          this.#counts.matched += 1;
        } else if (!this.#pending.has(mailbox)) {
          this.#pending.set(mailbox, now);
        }
      }
    });
  }

  poll(): void {
    if (this.#closed || this.#polling) return;
    this.#polling = true;
    try {
      this.#guard("poll", () => {
        this.#read();
        this.#settle();
      });
    } finally {
      this.#polling = false;
    }
  }

  stats(): ShadowStats {
    return {
      ...this.#counts,
      pending: this.#pending.size,
      gapHistogram: { boundsUs: GAP_BUCKET_BOUNDS_US, counts: [...this.#histogram] },
    };
  }

  close(): void {
    if (this.#closed) return;
    this.poll();
    this.#closed = true;
    for (const timer of this.#timers) this.#guard("timer", () => timer.cancel());
    this.#timers = [];
    this.#writeStats();
    this.#guard("summary", () =>
      this.#o.logger?.info("journal shadow: summary at close", { ...this.stats() }),
    );
    for (const state of this.#series.values()) state.reader.resume(undefined);
    this.#series.clear();
  }

  // -- reading ------------------------------------------------------------------------------

  #read(): void {
    const marker = this.#o.settings().journal.mode === "scan" ? undefined : this.#readMarker();
    if (!marker) {
      this.#goInert();
      return;
    }
    const now = this.#o.clock.now();
    if (this.#epoch !== undefined && this.#epoch !== marker.epoch) {
      // The journal was reset or bumped: the old cursors are void and the new epoch is all news.
      this.#countGap(now);
      this.#series.clear();
      this.#baselined = true;
    }
    this.#epoch = marker.epoch;
    this.#everActive = true;
    const found = this.#discover(marker.epoch);
    if (found) this.#dropVanished(found);
    this.#baselined = true;
    for (const state of this.#series.values()) this.#readSeries(state, now);
  }

  #goInert(): void {
    this.#sawInert = true;
    this.#epoch = undefined;
    this.#series.clear();
    // A change waiting for a notice has nothing to be compared with: forget it, count nothing.
    this.#pending.clear();
    this.#unclaimed.clear();
  }

  #readMarker(): { epoch: string } | undefined {
    let raw: Uint8Array;
    try {
      raw = this.#fs.readFile(markerPath(this.#o.journalDir));
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(Buffer.from(raw).toString("utf8"));
    } catch {
      return undefined;
    }
    const m = value as { major?: unknown; state?: unknown; epoch?: unknown } | null;
    if (!m || m.state !== "ready" || m.major !== FORMAT_MAJOR || !isIdentifier(m.epoch))
      return undefined;
    return { epoch: m.epoch };
  }

  /** Adds the series found under the epoch; returns their keys, or undefined when a listing failed (so nothing is called removed). */
  #discover(epoch: string): Set<string> | undefined {
    const root = epochPath(this.#o.journalDir, epoch);
    const found = new Set<string>();
    let complete = true;
    for (const host of this.#listNames(root, () => (complete = false))) {
      if (!isHostId(host)) continue;
      for (const series of this.#listNames(join(root, host), () => (complete = false))) {
        if (!isIdentifier(series)) continue;
        const key = `${host}/${series}`;
        found.add(key);
        if (this.#series.has(key)) continue;
        this.#open(join(root, host, series), epoch, host, series);
      }
    }
    return complete ? found : undefined;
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

  #open(dir: string, epoch: string, host: string, series: string): void {
    const { frameMaxBytes, tailReopenAttempts } = this.#o.settings().journal;
    const reader = new SeriesReader({
      dir,
      epoch,
      host,
      series,
      limits: { frameMaxBytes, tailReopenAttempts },
      fs: this.#fs,
    });
    // Everything found at the first active poll of a journal that already existed is history.
    if (!this.#baselined && !this.#sawInert) reader.resume(reader.recordedEnd());
    else this.#counts.seriesCreated += 1;
    this.#counts.seriesSeen += 1;
    this.#series.set(`${host}/${series}`, {
      reader,
      dir,
      host,
      series,
      growthAt: this.#o.clock.now(),
    });
  }

  #dropVanished(found: Set<string>): void {
    for (const key of this.#series.keys()) {
      if (found.has(key)) continue;
      this.#series.delete(key);
      this.#counts.seriesRemoved += 1;
    }
  }

  #readSeries(state: SeriesState, now: number): void {
    if (state.broken !== undefined) {
      if (this.#listing(state.dir) === state.broken) return;
      state.broken = undefined;
      state.reader.resume(state.reader.recordedEnd());
    }
    // Bound of an idle pass (the owner polls it on every watch event): a retired series costs no
    // call, a series with nothing new costs two stats (its segment's size and whether a next one
    // exists, which is exactly what the reader would look at first), and only a series with news is
    // opened. The shadow exists only in shadow mode (journal.mode), which is opt-in.
    const cursor = state.reader.cursor();
    if (cursor && this.#retired(state, now)) return;
    // Where the pass starts and how many bytes were there to read: a fresh reader starts at the lowest segment.
    const segmentBefore = cursor?.segment ?? this.#lowestSegment(state);
    const sizeBefore = segmentBefore === undefined ? undefined : this.#sizeOf(state, segmentBefore);
    if (cursor && sizeBefore === cursor.offset && !this.#sizeOf(state, cursor.segment + 1)) return;
    const out = state.reader.poll();
    if (out.frames.length > 0 || out.gaps.length > 0) state.growthAt = now;
    let tornGap = false;
    for (const gap of out.gaps) {
      this.#countGap(now);
      if (gap.reason === "torn-tail") tornGap = true;
      this.#logGap(state, gap);
    }
    if (out.discarded) {
      const reason = out.gaps.find((g) => BROKEN.has(g.reason));
      if (reason) state.broken = this.#listing(state.dir);
      else state.reader.resume(state.reader.recordedEnd());
    }
    this.#trackTorn(state, segmentBefore, sizeBefore, tornGap);
    for (const frame of out.frames) this.#notice(frame.body, now);
  }

  #trackTorn(
    state: SeriesState,
    segmentBefore: number | undefined,
    sizeBefore: number | undefined,
    tornGap: boolean,
  ): void {
    const cursor = state.reader.cursor();
    if (tornGap) {
      state.torn = undefined;
      return;
    }
    if (state.torn && cursor) {
      const passed =
        cursor.segment > state.torn.segment ||
        (cursor.segment === state.torn.segment && cursor.offset > state.torn.offset);
      if (passed) {
        this.#counts.tornCompleted += 1;
        state.torn = undefined;
      }
    }
    // Bytes beyond the cursor that existed before the pass began and were not consumed: torn.
    if (
      !state.torn &&
      cursor &&
      segmentBefore === cursor.segment &&
      sizeBefore !== undefined &&
      sizeBefore > cursor.offset
    ) {
      state.torn = { segment: cursor.segment, offset: cursor.offset };
    }
  }

  /**
   * Quiet for longer than journal.registryStaleMs with no live registry record: its writer is gone,
   * so it cannot grow. The registry is read at most once per journal.registryRefreshMs; a series
   * that revives is picked up by the first pass after that. Unreadable registry: nothing retires.
   */
  #retired(state: SeriesState, now: number): boolean {
    const { registryStaleMs } = this.#o.settings().journal;
    if (now - state.growthAt < registryStaleMs) return false;
    const live = this.#liveSeries(now);
    return live !== undefined && !live.has(`${state.host}/${state.series}`);
  }

  #liveSeries(now: number): Set<string> | undefined {
    const { registryStaleMs, registryRefreshMs } = this.#o.settings().journal;
    const cached = this.#liveCache;
    if (cached && now - cached.at < registryRefreshMs) return cached.keys;
    let keys: Set<string> | undefined = new Set();
    const root = join(this.#o.journalDir, REGISTRY_DIR);
    try {
      for (const host of this.#fs.list(root)) {
        for (const file of this.#fs.list(join(root, host))) {
          try {
            const r = JSON.parse(
              Buffer.from(this.#fs.readFile(join(root, host, file))).toString("utf8"),
            ) as { refreshedAt?: unknown } | null;
            const at = typeof r?.refreshedAt === "number" ? r.refreshedAt : Number.NaN;
            if (Number.isFinite(at) && now - at <= registryStaleMs)
              keys.add(`${host}/${file.replace(/\.json$/, "")}`);
          } catch {
            // One unreadable record: its series is not proven live, which is the retiring side.
          }
        }
      }
    } catch (error) {
      if (!isNotFound(error)) keys = undefined;
    }
    this.#liveCache = { at: now, keys };
    return keys;
  }

  #lowestSegment(state: SeriesState): number | undefined {
    try {
      return this.#fs
        .list(state.dir)
        .map(parseSegmentName)
        .filter((n): n is number => n !== undefined)
        .sort((a, b) => a - b)[0];
    } catch {
      return undefined;
    }
  }

  #sizeOf(state: SeriesState, segment: number): number | undefined {
    try {
      return this.#fs.statSize(join(state.dir, segmentName(segment)));
    } catch {
      return undefined;
    }
  }

  #listing(dir: string): string {
    try {
      return this.#fs.list(dir).sort().join("\n");
    } catch {
      return "";
    }
  }

  #notice(body: Record<string, unknown>, now: number): void {
    const notice = parseNotice(body);
    const mailbox = notice.mailbox;
    if (mailbox === undefined) return;
    if (notice.kind !== "unknown") {
      const gap = notice.gapUs;
      if (typeof gap === "number" && Number.isFinite(gap) && gap >= 0) this.#bucket(gap);
    }
    if (this.#pending.delete(mailbox)) {
      this.#counts.matched += 1;
      return;
    }
    const waiting = this.#unclaimed.get(mailbox);
    if (waiting) waiting.count += 1;
    else this.#unclaimed.set(mailbox, { at: now, count: 1 });
  }

  #bucket(gapUs: number): void {
    const at = GAP_BUCKET_BOUNDS_US.findIndex((bound) => gapUs <= bound);
    this.#histogram[at < 0 ? GAP_BUCKET_BOUNDS_US.length : at]! += 1;
  }

  #countGap(now: number): void {
    this.#counts.gaps += 1;
    this.#lastGapAt = now;
  }

  #logGap(state: SeriesState, gap: Gap): void {
    this.#guard("log", () =>
      this.#o.logger?.debug("journal shadow: gap", {
        series: `${state.host}/${state.series}`,
        reason: gap.reason,
        segment: gap.segment,
        offset: gap.offset,
      }),
    );
  }

  // -- comparing ----------------------------------------------------------------------------

  /** Settles every comparison whose grace window ended. */
  #settle(): void {
    const { noticeGraceMs: grace } = this.#o.settings().journal;
    const now = this.#o.clock.now();
    let dropsKnown: boolean | undefined;
    for (const [mailbox, at] of this.#pending) {
      if (now - at < grace) continue;
      this.#pending.delete(mailbox);
      // TODO(#303): a failing writer's registry record stops refreshing at the failure, so a drop made more than journal.registryStaleMs, less one backstop poll and two graces, after the failure is counted unannounced (an older build) here; the settings rule of #285 covers drops only up to the moment the record stops refreshing.
      dropsKnown ??= this.#dropsReported(now);
      const gapSeen = this.#lastGapAt !== undefined && this.#lastGapAt >= at - grace;
      if (dropsKnown || gapSeen) this.#counts.unattributed += 1;
      else {
        this.#counts.unannounced += 1;
        this.#noteUnannounced(mailbox);
      }
    }
    for (const [mailbox, waiting] of this.#unclaimed) {
      if (now - waiting.at < grace) continue;
      this.#unclaimed.delete(mailbox);
      const seen = this.#observed.get(mailbox);
      // A trailing notice of a change the walk coalesced with an earlier one is not a miss.
      if (seen !== undefined && Math.abs(seen - waiting.at) <= grace) continue;
      this.#counts.noticeOnly += 1;
    }
    for (const [mailbox, at] of this.#observed)
      if (now - at > grace + grace) this.#observed.delete(mailbox);
  }

  #noteUnannounced(mailbox: string): void {
    if (this.#warnedUnannounced) return;
    this.#warnedUnannounced = true;
    this.#guard("log", () =>
      this.#o.logger?.debug(
        "journal shadow: the walk found a change no notice announced, so a writer on this data root does not announce its writes (an older pelegate build?); notices stay advisory and discovery is unchanged",
        { mailbox },
      ),
    );
  }

  /**
   * Whether a fresh registry record reports dropped notices or a failing writer. A closed writer's
   * record (`closedAt`) counts too: it is kept, and refreshed at close, only to carry recent drops.
   */
  #dropsReported(now: number): boolean {
    const { registryStaleMs } = this.#o.settings().journal;
    const root = join(this.#o.journalDir, REGISTRY_DIR);
    const quiet = (): void => undefined;
    for (const host of this.#listNames(root, quiet)) {
      for (const file of this.#listNames(join(root, host), quiet)) {
        let value: unknown;
        try {
          value = JSON.parse(
            Buffer.from(this.#fs.readFile(join(root, host, file))).toString("utf8"),
          );
        } catch {
          continue;
        }
        const r = value as {
          refreshedAt?: unknown;
          stats?: { dropped?: unknown; state?: unknown };
        } | null;
        if (!r) continue;
        const at =
          typeof r.refreshedAt === "number"
            ? r.refreshedAt
            : typeof r.refreshedAt === "string"
              ? Date.parse(r.refreshedAt)
              : Number.NaN;
        const dropped = r.stats?.dropped;
        // A writer in state failing explains a miss before it has counted anything.
        const explains =
          r.stats?.state === "failing" || (typeof dropped === "number" && dropped > 0);
        if (Number.isFinite(at) && now - at <= registryStaleMs && explains) return true;
      }
    }
    return false;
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
