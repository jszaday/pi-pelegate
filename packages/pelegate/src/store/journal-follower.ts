// The process's journal follower (docs/design-mailbox-journal.md sections 5.4, 5.5, 7.2 and 13,
// slice 6b): the one reader of the change journal in a process. It reads every series of the
// journal's current epoch with one SeriesReader each, coalesces the notices of a poll by mailbox and
// hands every subscriber the same batch: the changed mailboxes and the reasons to reconcile. It acts
// on nothing; its subscribers are the shadow comparison (store/journal-shadow.ts) in shadow mode,
// and the owner watcher, the status tracker, the reconcile scheduler and the unannounced-writer
// alert in journal mode (#281).
//
// Decisions:
// - One per process, built by the composition root with the process's journal (ProcessJournal), so
//   a process never keeps two sets of cursors that can disagree or reads a series twice.
// - Inert when journal.mode is "scan" or the marker is absent, unreadable, not ready or of another
//   major: it reads nothing then and drops every cursor, so a scan-mode tree is never read.
// - Series present at the first active poll are read from their recorded end (their history is not
//   news); a series first seen later, or any series when the journal did not exist or the epoch
//   changed, is read from byte 0 of its lowest segment (section 5.4).
// - Cursors live in memory for the follower's life and only ever sit at a frame boundary: the reader
//   commits a cursor only past a frame it decoded, and the follower resumes one only at a series'
//   recorded end (section 5.4). A gap is reported and the cursor restarts at the recorded end. A
//   series whose header is wrong (epoch, identity, header, version) is set aside until its segment
//   list changes, so a damaged file is reported once, not once per pass.
// - One series that cannot be read never stops the others (#309): each series is opened and read
//   in its own catch. A failure is a `gap` reason with reason `io`, reported once when it starts
//   and not again until a pass of that series runs without one, and logged once per distinct
//   failure; the series is retried on every poll, at the cost of the calls one read attempt makes.
//   A failed read keeps the cursor where it was, so it loses nothing; a failed lookup of a
//   recorded end leaves the series to read from byte 0 at the baseline (counted as created, so the
//   baseline's `found - created` stays the series resumed at their end), and after the baseline it
//   is retried on the next poll. A poll with such failures is still complete: it read every series
//   it could, and its reasons name the ones it could not.
// - Resuming at a recorded end after the reader started skips what the series was appended since
//   the last reason was reported: a set-aside series whose files changed, or a series whose lookup
//   had failed. That resume is reported as a gap too (with the reason that set the series aside,
//   or `io`), so the scan that follows covers it.
// - A torn tail is "completed" only when bytes beyond the cursor existed before the pass began (so
//   the reader could not consume them) and a later pass moved past them without a torn-tail gap.
//   Bytes a writer appended during a pass are not torn.
// - Polls are driven by the callers; there is no timer here. Every subscriber receives every batch,
//   so two consumers polling share one read. See section 13, slice 6b, for who drives polls when
//   consumers want different cadences.
// - Never throws into a caller or a subscriber: every entry point is wrapped, each subscriber is
//   called in its own catch, a repeated failure is logged once per distinct message, and a pass does
//   one listing per host plus the new bytes per series.
import { join } from "node:path";
import type { Clock, Logger } from "../ports/runtime.ts";
import type {
  ChangedMailbox,
  JournalBatch,
  JournalFollower,
  JournalSubscriber,
  ReconcileReason,
} from "../ports/journal-follower.ts";
import type { Settings } from "../settings/schema.ts";
import { readsNotices } from "../settings/sections/journal.ts";
import {
  FORMAT_MAJOR,
  isHostId,
  isIdentifier,
  parseSegmentName,
  segmentName,
} from "../journal/format.ts";
import { isFileSystemError, isNotFound, nodeJournalFs, type JournalFs } from "../journal/fs.ts";
import { markerPath, epochPath } from "../journal/migration.ts";
import { parseNotice } from "../journal/notice.ts";
import { SeriesReader, type Cursor, type Gap } from "../journal/reader.ts";

export interface JournalFollowerOptions {
  /** The journal directory, `<dataRoot>/journal`. */
  journalDir: string;
  settings: () => Settings;
  clock: Clock;
  logger?: Logger;
  fs?: JournalFs;
}

const REGISTRY_DIR = "registry"; // pelegate-protocol: the presence registry directory directly under the journal directory
/** Reasons after which a series cannot be read again until its files change. */
const BROKEN = new Set(["epoch", "identity", "header", "version"]);
const NO_CHANGES: readonly ChangedMailbox[] = Object.freeze([]);
const NO_REASONS: readonly ReconcileReason[] = Object.freeze([]);
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface SeriesState {
  reader: SeriesReader;
  dir: string;
  host: string;
  series: string;
  /** A torn tail seen before a pass that could not consume it: where it started. */
  torn?: { segment: number; offset: number };
  /** Set aside after a header-class gap, until the series directory listing differs. */
  broken?: string;
  /** The gap reason that set it aside, reported again when it resumes. */
  brokenReason?: string;
  /** When the series was last seen to have something new (or was found), for retiring quiet ones. */
  growthAt: number;
  /** The reader must resume at the series' recorded end before it reads: the last lookup failed. */
  endPending?: boolean;
  /** The failure this series is in, already reported: the same one on a later poll is not news. */
  failing?: string;
}

/** A batch being read: notices coalesced by mailbox, in first-seen order. */
interface Draft {
  at: number;
  changed: Map<string, { notices: number; kinds: string[]; gapsUs: number[] }>;
  reconcile: ReconcileReason[];
  found: number;
  created: number;
  tornCompleted: number;
}

export function createJournalFollower(options: JournalFollowerOptions): JournalFollower {
  return new Follower(options);
}

class Follower implements JournalFollower {
  readonly #o: JournalFollowerOptions;
  readonly #fs: JournalFs;
  readonly #series = new Map<string, SeriesState>();
  #subscribers: JournalSubscriber[] = [];
  #epoch: string | undefined;
  /** The first active poll has run; later series are news. */
  #baselined = false;
  /** An inert poll was seen before the first active one: the journal did not exist when reading began. */
  #sawInert = false;
  #closed = false;
  #polling = false;
  #reported = new Set<string>();
  #liveCache: { at: number; keys: Set<string> | undefined } | undefined;
  /** Per live series, the drop count and failing state its registry record last showed. */
  readonly #drops = new Map<string, { dropped: number; failing: boolean }>();
  /** The batch of the poll in progress. */
  #draft: Draft | undefined;

  constructor(o: JournalFollowerOptions) {
    this.#o = o;
    this.#fs = o.fs ?? nodeJournalFs;
  }

  subscribe(subscriber: JournalSubscriber): () => void {
    if (this.#closed) return () => undefined;
    this.#subscribers = [...this.#subscribers, subscriber];
    return () => {
      this.#subscribers = this.#subscribers.filter((s) => s !== subscriber);
    };
  }

  poll(): void {
    if (this.#closed || this.#polling) return;
    this.#polling = true;
    try {
      let batch: JournalBatch | undefined;
      try {
        batch = this.#read();
      } catch (error) {
        this.#reportOnce("poll", error);
        // What was read before the failure is delivered: the cursors already moved past it.
        if (this.#draft) batch = this.#finish(this.#draft, true, false);
      }
      this.#draft = undefined;
      if (batch) this.#deliver(batch);
    } finally {
      this.#draft = undefined;
      this.#polling = false;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#subscribers = [];
    for (const state of this.#series.values()) state.reader.resume(undefined);
    this.#series.clear();
  }

  #deliver(batch: JournalBatch): void {
    // A snapshot: a subscriber that unsubscribes or subscribes another during delivery changes the next poll.
    for (const subscriber of this.#subscribers) {
      try {
        subscriber(batch);
      } catch (error) {
        this.#subscriberFailed(error);
      }
    }
  }

  // -- reading ------------------------------------------------------------------------------

  /** One pass. A throw before the marker is read delivers nothing; after it, `poll` delivers the draft. */
  #read(): JournalBatch {
    const now = this.#o.clock.now();
    const marker = this.#o.settings().journal.mode === "scan" ? undefined : this.#readMarker();
    if (!marker) {
      this.#goInert();
      return this.#finish(this.#newDraft(now), false, true);
    }
    const draft = this.#newDraft(now);
    this.#draft = draft;
    if (this.#epoch !== undefined && this.#epoch !== marker.epoch) {
      // The journal was reset or bumped: the old cursors are void and the new epoch is all news.
      draft.reconcile.push({ kind: "epoch", previous: this.#epoch, epoch: marker.epoch });
      this.#series.clear();
      this.#baselined = true;
    }
    this.#epoch = marker.epoch;
    const found = this.#discover(marker.epoch, draft);
    if (found) this.#dropVanished(found, draft);
    this.#baselined = true;
    for (const state of this.#series.values()) {
      try {
        this.#readSeries(state, draft);
      } catch (error) {
        // Not a file-system error the reader absorbed (those are io gaps): a bug, or a stub that
        // throws. It can come after the reader moved past frames it decoded, which are then lost,
        // so the cursor's position is part of the failure: a throw at another place is news.
        const at = state.reader.cursor();
        const where = at ? `${at.segment}:${at.offset}` : "start";
        this.#seriesFailed(state, `throw@${where}:${errorText(error)}`, at, error, draft);
      }
    }
    // Journal mode acts on a `drops` reason (a reconcile scan follows it), so the registry
    // is read every journal.registryRefreshMs, not only while some series is quiet (#281).
    if (readsNotices(this.#o.settings().journal.mode)) this.#liveSeries(now, draft);
    return this.#finish(draft, true, true);
  }

  #newDraft(at: number): Draft {
    return { at, changed: new Map(), reconcile: [], found: 0, created: 0, tornCompleted: 0 };
  }

  #finish(draft: Draft, active: boolean, complete: boolean): JournalBatch {
    const changed =
      draft.changed.size === 0
        ? NO_CHANGES
        : Object.freeze(
            [...draft.changed].map(([mailbox, c]) =>
              Object.freeze({
                mailbox,
                notices: c.notices,
                kinds: Object.freeze(c.kinds),
                gapsUs: Object.freeze(c.gapsUs),
              }),
            ),
          );
    return Object.freeze({
      at: draft.at,
      active,
      complete,
      changed,
      reconcile:
        draft.reconcile.length === 0
          ? NO_REASONS
          : Object.freeze(draft.reconcile.map((r) => Object.freeze(r))),
      series: Object.freeze({
        found: draft.found,
        created: draft.created,
        tornCompleted: draft.tornCompleted,
      }),
    });
  }

  #goInert(): void {
    this.#sawInert = true;
    this.#epoch = undefined;
    this.#series.clear();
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
  #discover(epoch: string, draft: Draft): Set<string> | undefined {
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
        this.#open(join(root, host, series), epoch, host, series, draft);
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

  #open(dir: string, epoch: string, host: string, series: string, draft: Draft): void {
    const { frameMaxBytes, tailReopenAttempts } = this.#o.settings().journal;
    const reader = new SeriesReader({
      dir,
      epoch,
      host,
      series,
      limits: { frameMaxBytes, tailReopenAttempts },
      fs: this.#fs,
    });
    const state: SeriesState = {
      reader,
      dir,
      host,
      series,
      growthAt: this.#o.clock.now(),
    };
    draft.found += 1;
    this.#series.set(`${host}/${series}`, state);
    // Everything found at the first active poll of a journal that already existed is history.
    if (this.#baselined || this.#sawInert) {
      draft.created += 1;
      return;
    }
    try {
      reader.resume(reader.recordedEnd());
    } catch (error) {
      // Its end cannot be read (#309): it is read from byte 0 instead, like a series created after
      // the baseline, so the failed lookup skips nothing and is no reason to reconcile. If the
      // failure persists, the read on this same poll reports and logs it, once; an error that is
      // not a file-system error is logged here too, under the same key, in case the read succeeds.
      draft.created += 1;
      if (!isFileSystemError(error)) this.#warnSeries(state, error);
    }
  }

  #dropVanished(found: Set<string>, draft: Draft): void {
    for (const key of this.#series.keys()) {
      if (found.has(key)) continue;
      this.#series.delete(key);
      draft.reconcile.push({ kind: "vanished", series: key });
    }
  }

  #readSeries(state: SeriesState, draft: Draft): void {
    const now = draft.at;
    if (state.broken !== undefined) {
      if (this.#listing(state.dir) === state.broken) return;
      // Still set aside until its recorded end is read: a failed lookup is retried next poll, and
      // the resume reports what it skips as the gap that set the series aside.
      if (!this.#resumeAtEnd(state, draft)) return;
      state.broken = undefined;
      state.brokenReason = undefined;
    } else if (state.endPending && !this.#resumeAtEnd(state, draft)) return;
    // Bound of an idle pass (the owner polls it on every watch event): a retired series costs no
    // call, a series with nothing new costs two stats (its segment's size and whether a next one
    // exists, which is exactly what the reader would look at first), and only a series with news is
    // opened. The follower reads in every mode but scan (journal.mode).
    const cursor = state.reader.cursor();
    if (cursor && this.#retired(state, now, draft)) return;
    // Where the pass starts and how many bytes were there to read: a fresh reader starts at the lowest segment.
    const segmentBefore = cursor?.segment ?? this.#lowestSegment(state);
    const sizeBefore = segmentBefore === undefined ? undefined : this.#sizeOf(state, segmentBefore);
    if (cursor && sizeBefore === cursor.offset && !this.#sizeOf(state, cursor.segment + 1)) return;
    const out = state.reader.poll();
    if (out.frames.length > 0 || out.gaps.length > 0) state.growthAt = now;
    let tornGap = false;
    let ioGap = false;
    const key = `${state.host}/${state.series}`;
    for (const gap of out.gaps) {
      if (gap.reason === "io") {
        // The cursor sits past the last frame delivered, so the next pass retries without a loss,
        // and frames read before the error are delivered with it. The reason only says the
        // series is not followed in full, so an io failure is news only after a pass without
        // one, not each time it recurs further on (an intermittent EMFILE that lets each pass
        // read a little would otherwise ask for a scan on every poll).
        ioGap = true;
        this.#seriesFailed(state, "io", gap, gap.message, draft);
        continue;
      }
      draft.reconcile.push({
        kind: "gap",
        series: key,
        reason: gap.reason,
        segment: gap.segment,
        offset: gap.offset,
      });
      if (gap.reason === "torn-tail") tornGap = true;
      this.#logGap(key, gap);
    }
    if (!ioGap) state.failing = undefined;
    if (out.discarded) {
      const reason = out.gaps.find((g) => BROKEN.has(g.reason));
      if (reason) {
        state.broken = this.#listing(state.dir);
        state.brokenReason = reason.reason;
      } else this.#resumeAtEnd(state, draft);
    }
    this.#trackTorn(state, segmentBefore, sizeBefore, tornGap, draft);
    for (const frame of out.frames) this.#notice(frame.body, key, draft);
  }

  /**
   * Resumes the reader at the series' recorded end. On failure the series is reported and the
   * lookup retried on the next poll; when a retry succeeds what the series held meanwhile is
   * skipped, so that is reported too. Returns whether the reader resumed.
   */
  #resumeAtEnd(state: SeriesState, draft: Draft): boolean {
    let end: Cursor | undefined;
    try {
      end = state.reader.recordedEnd();
    } catch (error) {
      state.endPending = true;
      this.#seriesFailed(state, `end:${errorText(error)}`, undefined, error, draft);
      return false;
    }
    state.reader.resume(end);
    // A set-aside series, or one whose lookup failed before, resumes past whatever it was
    // appended meanwhile, which no reason has covered yet.
    if (state.endPending || state.broken !== undefined) {
      draft.reconcile.push({
        kind: "gap",
        series: `${state.host}/${state.series}`,
        reason: state.brokenReason ?? "io",
        segment: end?.segment ?? 0,
        offset: end?.offset ?? 0,
      });
    }
    state.endPending = false;
    state.failing = undefined;
    return true;
  }

  /**
   * A series that could not be read: reported once per failure, and logged once per distinct one.
   * `error` is the error thrown, or the reader's message for an io gap.
   */
  #seriesFailed(
    state: SeriesState,
    failure: string,
    at: Cursor | undefined,
    error: unknown,
    draft: Draft,
  ): void {
    if (state.failing === failure) return;
    state.failing = failure;
    const series = `${state.host}/${state.series}`;
    draft.reconcile.push({
      kind: "gap",
      series,
      reason: "io",
      segment: at?.segment ?? 0,
      offset: at?.offset ?? 0,
    });
    this.#warnSeries(state, error);
  }

  /** Logs once per series and cause; a reader message (a string) is a file-system error. */
  #warnSeries(state: SeriesState, error: unknown): void {
    const series = `${state.host}/${state.series}`;
    const cause = errorText(error);
    const action =
      typeof error === "string" || isFileSystemError(error)
        ? "Check the permissions of its directory under the journal directory."
        : "It is not a file-system error, so it is likely a bug in pelegate: report it with this line.";
    this.#warnOnce(
      `series ${series}: ${cause}`,
      `journal follower: series ${series} could not be read (${cause}); the other series are read as usual, this one is retried on every poll, and a reconcile scan covers what it holds meanwhile. ${action}`,
    );
  }

  #trackTorn(
    state: SeriesState,
    segmentBefore: number | undefined,
    sizeBefore: number | undefined,
    tornGap: boolean,
    draft: Draft,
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
        draft.tornCompleted += 1;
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
  #retired(state: SeriesState, now: number, draft: Draft): boolean {
    const { registryStaleMs } = this.#o.settings().journal;
    if (now - state.growthAt < registryStaleMs) return false;
    const live = this.#liveSeries(now, draft);
    return live !== undefined && !live.has(`${state.host}/${state.series}`);
  }

  /**
   * The series with a fresh registry record, read at most once per journal.registryRefreshMs; each
   * read reports a `drops` reason for a record that newly reports drops or a failing writer. In
   * shadow mode it runs only while some series is quiet past journal.registryStaleMs, in journal
   * mode on every poll (#281).
   */
  #liveSeries(now: number, draft: Draft): Set<string> | undefined {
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
            ) as {
              refreshedAt?: unknown;
              stats?: { dropped?: unknown; state?: unknown };
            } | null;
            const at = typeof r?.refreshedAt === "number" ? r.refreshedAt : Number.NaN;
            if (Number.isFinite(at) && now - at <= registryStaleMs) {
              const key = `${host}/${file.replace(/\.json$/, "")}`;
              keys.add(key);
              this.#noteDrops(key, r?.stats, draft);
            }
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

  /** A live record that reports more drops than last time, or newly reports a failing writer. */
  #noteDrops(
    key: string,
    stats: { dropped?: unknown; state?: unknown } | undefined,
    draft: Draft,
  ): void {
    const dropped = typeof stats?.dropped === "number" ? stats.dropped : 0;
    const failing = stats?.state === "failing";
    const before = this.#drops.get(key) ?? { dropped: 0, failing: false };
    if (dropped > before.dropped || (failing && !before.failing))
      draft.reconcile.push({ kind: "drops", series: key });
    this.#drops.set(key, {
      dropped: Math.max(dropped, before.dropped),
      failing,
    });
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

  /** Coalesces one frame into the draft by mailbox. */
  #notice(body: Record<string, unknown>, series: string, draft: Draft): void {
    const notice = parseNotice(body);
    const mailbox = notice.mailbox;
    if (mailbox === undefined) {
      draft.reconcile.push({ kind: "unreadable-notice", series });
      return;
    }
    let entry = draft.changed.get(mailbox);
    if (!entry) {
      entry = { notices: 0, kinds: [], gapsUs: [] };
      draft.changed.set(mailbox, entry);
    }
    entry.notices += 1;
    entry.kinds.push(
      notice.kind !== "unknown" && notice.recordKind !== undefined
        ? `${notice.kind}:${notice.recordKind}`
        : notice.kind,
    );
    if (notice.kind !== "unknown") {
      const gap = notice.gapUs;
      if (typeof gap === "number" && Number.isFinite(gap) && gap >= 0) entry.gapsUs.push(gap);
    }
  }

  #logGap(series: string, gap: Gap): void {
    try {
      this.#o.logger?.debug("journal follower: gap", {
        series,
        reason: gap.reason,
        segment: gap.segment,
        offset: gap.offset,
      });
    } catch {}
  }

  // -- never throw ---------------------------------------------------------------------------

  /** One log line per distinct subscriber failure; the follower and the other subscribers carry on. */
  #subscriberFailed(error: unknown): void {
    const cause = error instanceof Error ? error.message : String(error);
    const key = `subscriber: ${cause}`;
    if (this.#reported.has(key)) return;
    this.#reported.add(key);
    try {
      this.#o.logger?.warn(
        `journal follower: a subscriber failed (${cause}); the other subscribers still received the batch and the next poll delivers again.`,
      );
    } catch {}
  }

  /** One log line per distinct failure, so a broken journal cannot flood the log or the caller. */
  #reportOnce(what: string, error: unknown): void {
    const cause = errorText(error);
    this.#warnOnce(
      `${what}: ${cause}`,
      `journal follower: ${what} failed (${cause}); notices read from the journal may be incomplete and discovery is unaffected. Check the journal directory's permissions, or set journal.mode to scan.`,
    );
  }

  #warnOnce(key: string, message: string): void {
    if (this.#reported.has(key)) return;
    this.#reported.add(key);
    try {
      this.#o.logger?.warn(message);
    } catch {}
  }
}
