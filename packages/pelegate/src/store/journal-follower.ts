// The process's journal follower (docs/design-mailbox-journal.md sections 5.4, 5.5, 7.2 and 13,
// slice 6b): the one reader of the change journal in a process. It reads every series of the
// journal's current epoch with one SeriesReader each, coalesces the notices of a poll by mailbox and
// hands every subscriber the same batch: the changed mailboxes and the reasons to reconcile. It acts
// on nothing; its subscribers are the owner watcher, the status tracker, the reconcile scheduler
// and the unannounced-writer alert (#281).
//
// Decisions:
// - One per process, built by the composition root with the process's journal (ProcessJournal), so
//   a process never keeps two sets of cursors that can disagree or reads a series twice.
// - Inert when the marker is absent, unreadable, not ready or of another major: it reads nothing
//   then and drops every cursor.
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
// - Polls are driven by the callers; the follower's only timer is the early poll below. Every
//   subscriber receives every batch, so two consumers polling share one read. See section 13,
//   slice 6b, for who drives polls when consumers want different cadences.
// - Early polls (#310, section 5.4): while a caller holds `wakeOnChange`, the follower keeps one
//   `fs.watch` per directory where a change can mean news: the journal directory (the marker: the
//   journal created, reset or bumped), the epoch directory (a new host), each host directory (a new
//   series) and each series directory that is not retired (an append, or the next segment). One
//   non-recursive watch per directory, since a directory watch reports changes to the files in it
//   and recursive watching is not portable to Linux on every supported Node version; never one per
//   segment file, and none per mailbox. A watch event runs one poll on a zero-delay timer, at most
//   one per `journal.wakeMinIntervalMs` after the last poll, so a burst of events, or an event
//   that arrives while a poll is pending, costs one poll; a poll run for any other reason cancels
//   the pending one, since it reads the same bytes. The poll is delivered like any other, so a
//   caller that re-arms its timer on every batch (the owner watcher) does not poll again after it.
//   The set of watches follows what each poll found; when a poll adds one, it polls early once
//   more, so a write between the read and the watch waits for no timer.
// - The watch is only an optimization: inotify and its peers do not report writes made on another
//   host of a network mount, so callers keep their timer, and every behaviour above holds without
//   it. A watch that cannot be set up (other than for a missing directory, which the next poll
//   retries) or that fails later is closed, logged once per distinct cause, and not tried again on
//   that directory for `mailbox.watchFallbackPollMs`; it never schedules a poll, so a failing watch
//   cannot spin, and it pins nothing, since the next attempt after that interval may succeed.
// - Never throws into a caller or a subscriber: every entry point is wrapped, each subscriber is
//   called in its own catch, a repeated failure is logged once per distinct message, and a pass does
//   one listing per host plus the new bytes per series.
import { lstatSync, watch } from "node:fs";
import { basename, join } from "node:path";
import type { Clock, Logger, TimerHandle } from "../ports/runtime.ts";
import type {
  ChangedMailbox,
  JournalBatch,
  JournalFollower,
  JournalSubscriber,
  ReconcileReason,
} from "../ports/journal-follower.ts";
import type { Settings } from "../settings/schema.ts";
import {
  FORMAT_MAJOR,
  isHostId,
  isIdentifier,
  parseSegmentName,
  segmentName,
} from "../journal/format.ts";
import { isFileSystemError, isNotFound, nodeJournalFs, type JournalFs } from "../journal/fs.ts";
import { markerPath, epochPath } from "../journal/migration.ts";
import { parseNotice, scopeDigest } from "../journal/notice.ts";
import { SeriesReader, type Cursor, type Gap } from "../journal/reader.ts";

export interface JournalFollowerOptions {
  /** The journal directory, `<dataRoot>/journal`. */
  journalDir: string;
  settings: () => Settings;
  clock: Clock;
  logger?: Logger;
  fs?: JournalFs;
  /** Starts a watch on one directory (`nodeWatchDir` by default); a test injects a stand-in. */
  watchDir?: WatchDir;
}

/**
 * A watch on one directory: `onEvent` on any change in it, `onError` when the watch fails later.
 * The directory itself being removed or replaced must reach `onError` as a not-found error
 * (`ENOENT`), so the follower drops the watch and sets up a new one on whatever is at the path.
 */
export type WatchDir = (
  dir: string,
  onEvent: () => void,
  onError: (error: unknown) => void,
) => { close(): void };

/** The part of node's `fs.watch` that `watchDirWith` uses; a test injects a stand-in. */
export type FsWatch = (
  dir: string,
  options: { persistent: boolean },
  listener: (event: string, name: string | Buffer | null) => void,
) => { on(event: "error", listener: (error: unknown) => void): unknown; close(): void };

/** What makes a directory the same one: device, inode and birth time, or undefined when it is gone. */
export const dirIdentity = (dir: string): string | undefined => {
  const st = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.dev}:${st.ino}:${st.birthtimeNs}` : undefined;
};

/**
 * A directory watch on `fsWatch`, not persistent, so a watch never keeps a process alive. On Linux
 * a watched directory that is removed reports `rename` with its own name and then nothing, not an
 * `error`, even once a new directory is made at the same path (#310 review). On macOS FSEvents also
 * reports `rename` with the directory's own name for a directory that is still there, for example
 * the late report of its creation (#323), and a watch set up again rebuilds the process's shared
 * FSEvents stream, which loses events. So an event with the directory's own name is reported as not
 * found only when the path is gone or holds another directory than the one watched (device, inode
 * and birth time differ). The birth time tells apart a new directory that reuses the old inode; on a
 * file system with no birth time that also reuses it at once, the dead watch stays, and the poll
 * still reads everything.
 */
export function watchDirWith(
  fsWatch: FsWatch,
  identify: (dir: string) => string | undefined = dirIdentity,
): WatchDir {
  return (dir, onEvent, onError) => {
    const self = basename(dir);
    // Taken before the watch: a replacement in between costs one watch set up again, never a miss.
    const watched = identify(dir);
    const watcher = fsWatch(dir, { persistent: false }, (event, name) => {
      onEvent();
      if (event !== "rename" || name === null || String(name) !== self) return;
      if (identify(dir) !== watched)
        onError(Object.assign(new Error(`${dir} was removed or replaced`), { code: "ENOENT" }));
    });
    watcher.on("error", onError);
    return watcher;
  };
}

/**
 * Node's `fs.watch` through `watchDirWith`. On macOS FSEvents reports no append to a file held open,
 * so there a series directory's watch wakes the follower for a rotation but not for an append, which
 * waits for the caller's timer poll (docs/design-mailbox-journal.md section 5.4).
 * TODO(#329): an early wake for appends on macOS, if its latency is reported as a problem.
 */
export const nodeWatchDir: WatchDir = watchDirWith(watch);

const REGISTRY_DIR = "registry"; // pelegate-protocol: the presence registry directory directly under the journal directory
/** Reasons after which a series cannot be read again until its files change. */
const BROKEN = new Set(["epoch", "identity", "header", "version"]);
const NO_CHANGES: readonly ChangedMailbox[] = Object.freeze([]);
const NO_REASONS: readonly ReconcileReason[] = Object.freeze([]);
const NO_SCOPES: readonly string[] = Object.freeze([]);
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
  /** Its last pass found it retired: its writer is gone, so its directory is not watched. */
  retired?: boolean;
  /** The reader must resume at the series' recorded end before it reads: the last lookup failed. */
  endPending?: boolean;
  /** The failure this series is in, already reported: the same one on a later poll is not news. */
  failing?: string;
  /** The last pass found nothing past the cursor and no next segment (#256). */
  drained?: boolean;
}

/** What the notices of one mailbox said so far in a poll (`ChangedMailbox`). */
interface Coalesced {
  notices: number;
  kinds: string[];
  gapsUs: number[];
  scopes: string[];
  unscoped: boolean;
}

/** A batch being read: notices coalesced by mailbox, in first-seen order. */
interface Draft {
  at: number;
  changed: Map<string, Coalesced>;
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
  readonly #watchDir: WatchDir;
  /** Open `wakeOnChange` holds; the watches exist only while there is one. */
  #holds = 0;
  /** Host directory names the last listing of the epoch directory found. */
  #hosts: string[] = [];
  readonly #watchers = new Map<string, { close(): void }>();
  /** Directories whose watch failed (not for absence): the time before which it is not tried again. */
  readonly #watchRetryAt = new Map<string, number>();
  #wakeTimer: TimerHandle | undefined;
  /** When the last poll began, so early polls keep `journal.wakeMinIntervalMs` apart. */
  #polledAt: number | undefined;

  constructor(o: JournalFollowerOptions) {
    this.#o = o;
    this.#fs = o.fs ?? nodeJournalFs;
    this.#watchDir = o.watchDir ?? nodeWatchDir;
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
      // This poll reads whatever an early poll was pending for.
      this.#wakeTimer?.cancel();
      this.#wakeTimer = undefined;
      this.#polledAt = this.#o.clock.now();
      let batch: JournalBatch | undefined;
      try {
        batch = this.#read();
      } catch (error) {
        this.#reportOnce("poll", error);
        // What was read before the failure is delivered: the cursors already moved past it.
        if (this.#draft) batch = this.#finish(this.#draft, true, false);
      }
      this.#draft = undefined;
      // Before the delivery, which can take a while: a write after the read and before the watch
      // is covered by the early poll a new watch asks for.
      if (this.#holds > 0 && this.#attach() > 0) this.#wake();
      if (batch) this.#deliver(batch);
    } finally {
      this.#draft = undefined;
      this.#polling = false;
    }
  }

  wakeOnChange(): () => void {
    if (this.#closed) return () => undefined;
    this.#holds += 1;
    // What the last poll found, or the journal directory before any: the next poll adds the rest.
    if (this.#attach() > 0) this.#wake();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#holds -= 1;
      if (this.#holds === 0) this.#unwatch();
    };
  }

  scopeDigest(scopeId: string): string {
    return scopeDigest(scopeId);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#subscribers = [];
    this.#unwatch();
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
    const marker = this.#readMarker();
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
    this.#liveSeries(now, draft);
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
                scopes: c.scopes.length === 0 ? NO_SCOPES : Object.freeze(c.scopes),
                unscoped: c.unscoped,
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
    this.#hosts = [];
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
    const hosts: string[] = [];
    for (const host of this.#listNames(root, () => (complete = false))) {
      if (!isHostId(host)) continue;
      hosts.push(host);
      for (const series of this.#listNames(join(root, host), () => (complete = false))) {
        if (!isIdentifier(series)) continue;
        const key = `${host}/${series}`;
        found.add(key);
        if (this.#series.has(key)) continue;
        this.#open(join(root, host, series), epoch, host, series, draft);
      }
    }
    this.#hosts = hosts;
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
    for (const [key, state] of this.#series) {
      if (found.has(key)) continue;
      this.#series.delete(key);
      // A series retired with its cursor at its end, as the retention sweep removes it (#256): its
      // writer is gone and every byte was read, so its removal loses nothing and is no reason to
      // reconcile. A reader that had not caught up still reports it.
      if (state.drained && this.#retired(state, draft.at, draft)) continue;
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
    // opened.
    const cursor = state.reader.cursor();
    state.retired = cursor !== undefined && this.#retired(state, now, draft);
    if (state.retired) return;
    // Where the pass starts and how many bytes were there to read: a fresh reader starts at the lowest segment.
    const segmentBefore = cursor?.segment ?? this.#lowestSegment(state);
    const sizeBefore = segmentBefore === undefined ? undefined : this.#sizeOf(state, segmentBefore);
    if (cursor && sizeBefore === cursor.offset && !this.#sizeOf(state, cursor.segment + 1)) {
      state.drained = true;
      return;
    }
    state.drained = false;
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
   * read reports a `drops` reason for a record that newly reports drops or a failing writer. It
   * runs on every active poll (#281).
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
      entry = { notices: 0, kinds: [], gapsUs: [], scopes: [], unscoped: false };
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
      // TODO(#338): nothing reads gapsUs since #320; keep the notice field, decide whether the
      // follower should still collect it.
      if (typeof gap === "number" && Number.isFinite(gap) && gap >= 0) entry.gapsUs.push(gap);
    }
    // A mailbox's directory name hashes its scope, so its notices carry one digest at most and the
    // list stays that short; a notice without one, or one not trusted, may be any scope's (#343).
    const scope = notice.kind === "unknown" ? undefined : notice.scope;
    if (scope === undefined) entry.unscoped = true;
    else if (!entry.scopes.includes(scope)) entry.scopes.push(scope);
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

  // -- early polls (#310) ---------------------------------------------------------------------

  /** The directories where a change can mean news, from what the last poll found (see the header). */
  #watchDirs(): string[] {
    const dirs = [this.#o.journalDir];
    if (this.#epoch === undefined) return dirs;
    const root = epochPath(this.#o.journalDir, this.#epoch);
    dirs.push(root);
    for (const host of this.#hosts) dirs.push(join(root, host));
    for (const state of this.#series.values()) if (!state.retired) dirs.push(state.dir);
    return dirs;
  }

  /** Closes the watches no longer wanted and opens the missing ones; returns how many it opened. */
  #attach(): number {
    let added = 0;
    try {
      const wanted = new Set(this.#watchDirs());
      for (const [dir, watcher] of this.#watchers) {
        if (wanted.has(dir)) continue;
        this.#watchers.delete(dir);
        this.#closeWatcher(watcher);
      }
      for (const dir of this.#watchRetryAt.keys())
        if (!wanted.has(dir)) this.#watchRetryAt.delete(dir);
      const now = this.#o.clock.now();
      for (const dir of wanted) {
        if (this.#watchers.has(dir)) continue;
        const retryAt = this.#watchRetryAt.get(dir);
        if (retryAt !== undefined && now < retryAt) continue;
        let watcher: { close(): void } | undefined;
        let failed = false;
        try {
          watcher = this.#watchDir(
            dir,
            () => this.#wake(),
            (error) => {
              failed = true;
              this.#watchFailed(dir, watcher, error);
            },
          );
        } catch (error) {
          this.#watchFailed(dir, undefined, error);
          continue;
        }
        if (failed) {
          this.#closeWatcher(watcher);
          continue;
        }
        this.#watchers.set(dir, watcher);
        this.#watchRetryAt.delete(dir);
        added += 1;
      }
    } catch (error) {
      this.#reportOnce("watch", error);
    }
    return added;
  }

  /** A watch that failed: closed, left to the poll for mailbox.watchFallbackPollMs, logged once per cause. */
  #watchFailed(dir: string, watcher: { close(): void } | undefined, error: unknown): void {
    try {
      if (watcher !== undefined && this.#watchers.get(dir) === watcher) this.#watchers.delete(dir);
      this.#closeWatcher(watcher);
      if (this.#closed || this.#holds === 0) return;
      // Absent (not created yet, or removed under its watch) is no failure: the next poll's attach
      // follows the listing and tries again.
      if (isNotFound(error)) {
        this.#watchRetryAt.delete(dir);
        return;
      }
      const { watchFallbackPollMs } = this.#o.settings().mailbox;
      this.#watchRetryAt.set(dir, this.#o.clock.now() + watchFallbackPollMs);
      const code = (error as { code?: unknown } | null)?.code;
      const cause = typeof code === "string" ? code : errorText(error);
      this.#warnOnce(
        `watch: ${cause}`,
        `journal follower: a file-system watch on ${dir} failed (${errorText(error)}); notices written on this host are read at the next poll (every mailbox.watchFallbackPollMs) instead of at once, and the watch is tried again after that interval. On Linux, ENOSPC means the inotify watch limit (fs.inotify.max_user_watches) is reached. Another directory failing for the same cause is not logged again.`,
      );
    } catch {}
  }

  /** Schedules one early poll, unless one is pending; never throws, since a watch callback calls it. */
  #wake(): void {
    try {
      if (this.#closed || this.#holds === 0 || this.#wakeTimer !== undefined) return;
      const gap = this.#o.settings().journal.wakeMinIntervalMs;
      const since = this.#polledAt === undefined ? gap : this.#o.clock.now() - this.#polledAt;
      // A clock that stepped back waits one interval at most.
      const delay = Math.min(gap, Math.max(0, gap - since));
      this.#wakeTimer = this.#o.clock.setTimeout(() => {
        this.#wakeTimer = undefined;
        this.poll();
      }, delay);
    } catch (error) {
      this.#reportOnce("wake", error);
    }
  }

  #unwatch(): void {
    this.#wakeTimer?.cancel();
    this.#wakeTimer = undefined;
    for (const watcher of this.#watchers.values()) this.#closeWatcher(watcher);
    this.#watchers.clear();
    this.#watchRetryAt.clear();
  }

  #closeWatcher(watcher: { close(): void } | undefined): void {
    try {
      watcher?.close();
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
      `journal follower: ${what} failed (${cause}); notices read from the journal may be incomplete, so a change they miss is found by the reconcile scan within journal.reconcileMs. Check the journal directory's permissions.`,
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
