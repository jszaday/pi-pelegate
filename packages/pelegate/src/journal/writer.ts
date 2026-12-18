// The appender of one series (design-mailbox-journal.md sections 5.1, 5.2 and 5.5). One process
// appends to a series, so no append lock is needed; the frame is one write to a descriptor opened
// with O_APPEND. Nothing calls this yet (slice 6 wires it behind the store port).
import { join } from "node:path";
import { JournalError } from "./errors.ts";
import { isNotFound, nodeJournalFs, type JournalFs } from "./fs.ts";
import {
  FRAME_PREFIX_BYTES,
  encodeFrame,
  encodeHeaderBody,
  encodeJsonBody,
  makeHeader,
  parseSegmentName,
  segmentName,
} from "./format.ts";

/** The header and one full notice must fit a new segment, so rotation always makes room. */
const SEGMENT_HEADER_AND_NOTICE = 2; // pelegate-protocol: a segment holds at least its header frame and one notice frame
/** A reader drains segment N again after N + 1 appears, so N must still exist: keep two. */
const MIN_RETAINED_SEGMENTS = 2; // pelegate-protocol: drain-then-switch reads the old segment after the next is visible
const TEMP_SUFFIX = ".tmp"; // pelegate-protocol: a segment is built under this name, then linked

export interface WriterLimits {
  /** journal.frameMaxBytes */
  frameMaxBytes: number;
  /** journal.segmentMaxBytes */
  segmentMaxBytes: number;
  /** journal.retainedSegments: segments kept, the current one included. */
  retainedSegments: number;
  /**
   * Writes tried for one frame before giving up. A short write leaves a torn prefix in the file, so
   * each retry appends the whole frame again, never the remainder. Not a settings key yet: the
   * design sets no bound (slice 6, #254, owns the choice).
   */
  appendAttempts: number;
}

export interface WriterOptions {
  /** The series directory, `<journal>/<epoch>/<host>/<series>`; created when absent. */
  dir: string;
  epoch: string;
  host: string;
  series: string;
  limits: WriterLimits;
  fs?: JournalFs;
  /**
   * After a failed rotation the writer does not try again until this many milliseconds of
   * `monotonicNow` have passed, so a full or unwritable disk costs one attempt per window, not one
   * per append. Without it every append retries (the writer alone has no clock).
   */
  rotationRetryMs?: number;
  /** Monotonic milliseconds for `rotationRetryMs`; a wall-clock step must not pin the backoff. */
  monotonicNow?: () => number;
  /** Called once per episode when the writer cannot rotate and keeps appending to its current segment. */
  onIssue?: (message: string) => void;
}

export interface Appended {
  segment: number;
  /** Offset of the frame in its segment; a reader's cursor and a notice's identity use it. */
  offset: number;
  /** Bytes of the frame. */
  length: number;
}

export class SeriesWriter {
  readonly #o: WriterOptions;
  readonly #fs: JournalFs;
  #segment = 0;
  #fd = -1;
  #size = 0;
  #headerBytes = 0;
  #rotationFailing = false;
  /** Monotonic time before which a failed rotation is not attempted again. */
  #rotationRetryAt: number | undefined;
  /** A segment that is published (a reader can see it) but not yet opened by this writer. */
  #pending: { n: number; final: string; headerBytes: number } | undefined;

  private constructor(o: WriterOptions) {
    this.#o = o;
    this.#fs = o.fs ?? nodeJournalFs;
  }

  /** Creates the series directory and its first segment. */
  static open(o: WriterOptions): SeriesWriter {
    const { frameMaxBytes, segmentMaxBytes, retainedSegments, appendAttempts } = o.limits;
    if (segmentMaxBytes < SEGMENT_HEADER_AND_NOTICE * (FRAME_PREFIX_BYTES + frameMaxBytes)) {
      throw new JournalError(
        "bad-limits",
        `journal.segmentMaxBytes (${segmentMaxBytes}) cannot hold a header and one full notice of journal.frameMaxBytes (${frameMaxBytes}). Raise journal.segmentMaxBytes or lower journal.frameMaxBytes in the global pelegate settings.`,
      );
    }
    if (retainedSegments < MIN_RETAINED_SEGMENTS || appendAttempts < 1) {
      throw new JournalError(
        "bad-limits",
        `journal.retainedSegments (${retainedSegments}) must be at least ${MIN_RETAINED_SEGMENTS} (a reader drains the old segment after the next appears) and the append attempts (${appendAttempts}) at least 1. Fix the writer's limits.`,
      );
    }
    const w = new SeriesWriter(o);
    w.#fs.mkdir(o.dir);
    w.#pending = w.#link(1);
    try {
      w.#finishRotation();
    } catch (error) {
      // Nothing was appended, so remove the half-made first segment: a retry would otherwise meet
      // its own file and report another writer.
      w.#removeTemp(w.#pending.final);
      w.#pending = undefined;
      throw new JournalError(
        "rotation-incomplete",
        `The first journal segment in ${o.dir} was created but could not be opened (${error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error)}); it was removed. Free file descriptors or check the permissions of the data root, then open the writer again.`,
        error,
      );
    }
    return w;
  }

  get segment(): number {
    return this.#segment;
  }

  /** Bytes in the current segment, torn bytes of a short write included. */
  get size(): number {
    return this.#size;
  }

  /**
   * Appends one notice as one whole frame. The frame is checked against the cap first, so a bad
   * notice never touches the file. After a short write the torn prefix stays in the file and the
   * whole frame is appended again; readers skip the torn bytes by resynchronisation.
   */
  append(notice: Record<string, unknown>): Appended {
    if (this.#fd < 0 && !this.#pending) {
      throw new JournalError(
        "closed",
        "The journal writer is closed, so the notice was not written. Open a new series writer to append.",
      );
    }
    const frame = encodeFrame(encodeJsonBody(notice), this.#o.limits.frameMaxBytes);
    // A published successor must be adopted before anything else is written: the old segment is
    // already drained by readers that switched.
    if (this.#pending) this.#finishRotation();
    else if (
      this.#size + frame.length > this.#o.limits.segmentMaxBytes &&
      this.#size > this.#headerBytes &&
      !this.#rotationBackedOff()
    ) {
      this.#tryRotate();
    }
    const attempts = this.#o.limits.appendAttempts;
    for (let i = 0; i < attempts; i++) {
      let written: number;
      try {
        written = this.#fs.write(this.#fd, frame);
      } catch (error) {
        throw new JournalError(
          "io",
          `Appending a ${frame.length}-byte frame to journal segment ${segmentName(this.#segment)} failed (${error instanceof Error ? error.message : String(error)}). Free disk space or check the permissions of the data root. The journal is advisory, so mailbox records are unaffected.`,
          error,
        );
      }
      if (written === frame.length) {
        const offset = this.#size;
        this.#size += written;
        return { segment: this.#segment, offset, length: frame.length };
      }
      this.#size += written;
    }
    throw new JournalError(
      "short-write",
      `The journal write of a ${frame.length}-byte frame stayed short after ${attempts} attempts (segment ${segmentName(this.#segment)}). The disk may be full or the file system refusing writes: free space or check the data root. The journal is advisory, so mailbox records are unaffected.`,
    );
  }

  /**
   * Whether the segment this writer appends to is still the file at its path (design section 7.4).
   * False when the path is gone or names another file: a retention sweep or `forget-host` removed
   * the series, so appends would land in an unlinked file no reader sees. A writer that is closed
   * or between rotation steps reports true; any error other than "not found" is thrown.
   */
  intact(): boolean {
    if (this.#fd < 0 || this.#pending) return true;
    const own = this.#fs.fileId(this.#fd);
    try {
      return this.#fs.pathId(join(this.#o.dir, segmentName(this.#segment))) === own;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  /** Releases the descriptor. The field is cleared first: a close that throws still frees the fd number. */
  close(): void {
    this.#pending = undefined;
    const fd = this.#fd;
    this.#fd = -1;
    if (fd >= 0) this.#fs.close(fd);
  }

  #rotationBackedOff(): boolean {
    const at = this.#rotationRetryAt;
    const now = this.#o.monotonicNow;
    if (at === undefined || !now) return false;
    // A clock that went backwards must not extend the window past one full interval.
    const t = now();
    return t < at && at - t <= (this.#o.rotationRetryMs ?? 0);
  }

  #tryRotate(): void {
    try {
      this.#pending = this.#link(this.#segment + 1);
    } catch (error) {
      // The series directory is gone (a retention sweep or forget-host removed it): not a disk
      // problem, and no retry here can help. The caller opens a new series (design section 7.4).
      if (isNotFound(error) && !this.intact())
        throw new JournalError(
          "series-removed",
          `Journal series ${this.#o.series} was removed while this writer appended to it, so the notice was not written; open a new series.`,
          error,
        );
      if (this.#o.monotonicNow && this.#o.rotationRetryMs !== undefined)
        this.#rotationRetryAt = this.#o.monotonicNow() + this.#o.rotationRetryMs;
      if (this.#rotationFailing) return;
      this.#rotationFailing = true;
      const reason = error instanceof Error ? error.message : String(error);
      this.#o.onIssue?.(
        `The journal could not start segment ${segmentName(this.#segment + 1)} (${reason}); notices keep going to ${segmentName(this.#segment)}, which grows past journal.segmentMaxBytes until rotation works. Free disk space or check the data root.`,
      );
      return;
    }
    // From here the successor is visible to readers: either adopt it or fail loudly, never fall back.
    this.#rotationFailing = false;
    this.#rotationRetryAt = undefined;
    this.#finishRotation();
    try {
      this.#compact();
    } catch (error) {
      this.#o.onIssue?.(
        `The journal could not remove old segments of this series (${error instanceof Error ? error.message : String(error)}); they stay until the next rotation. Check the permissions of the data root.`,
      );
    }
  }

  /**
   * Builds segment `n` under a temporary name with its fsynced header, publishes it with an
   * exclusive link and removes the temporary name. A reader that sees `n` therefore finds a
   * complete header, and every notice of `n - 1` was written before it. The writer switches to it
   * in `#finishRotation`, retried until it succeeds.
   */
  #link(n: number): { n: number; final: string; headerBytes: number } {
    const { dir, epoch, host, series, limits } = this.#o;
    const name = segmentName(n);
    const final = join(dir, name);
    const temp = join(dir, `${name}${TEMP_SUFFIX}`);
    const header = encodeFrame(
      encodeHeaderBody(makeHeader({ epoch, host, series }, n)),
      limits.frameMaxBytes,
    );
    this.#fs.createFile(temp, header);
    try {
      this.#fs.link(temp, final);
    } catch (error) {
      this.#removeTemp(temp);
      if ((error as { code?: unknown } | null)?.code === "EEXIST") {
        throw new JournalError(
          "segment-exists",
          `Journal segment ${name} already exists in ${dir}, so another process appends to this series. A series has one writer: start a new series directory for this process.`,
        );
      }
      throw error;
    }
    // The segment is published now: whatever happens to the temporary name, the writer must adopt it.
    this.#removeTemp(temp);
    return { n, final, headerBytes: header.length };
  }

  /** Opens the published segment and switches to it; the old descriptor is released, its errors ignored. */
  #finishRotation(): void {
    const p = this.#pending!;
    let fd: number;
    try {
      fd = this.#fs.openAppend(p.final);
    } catch (error) {
      throw new JournalError(
        "rotation-incomplete",
        `Journal segment ${segmentName(p.n)} is published but this writer could not open it (${error instanceof Error ? error.message : String(error)}), so the notice was not written; the next append retries. Free file descriptors or check the permissions of the data root.`,
        error,
      );
    }
    const old = this.#fd;
    this.#fd = fd;
    this.#segment = p.n;
    this.#size = p.headerBytes;
    this.#headerBytes = p.headerBytes;
    this.#pending = undefined;
    if (old >= 0) {
      try {
        this.#fs.close(old);
      } catch {
        // the descriptor is released even when close reports an error; nothing to retry
      }
    }
  }

  /** One unlink per segment beyond `retainedSegments`, oldest first, of this series only. */
  #compact(): void {
    let names: string[];
    try {
      names = this.#fs.list(this.#o.dir);
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    const oldest = this.#segment - this.#o.limits.retainedSegments;
    const old = names
      .map((name) => ({ name, n: parseSegmentName(name) }))
      .filter((s): s is { name: string; n: number } => s.n !== undefined && s.n <= oldest)
      .sort((a, b) => a.n - b.n);
    for (const s of old) this.#unlinkQuietly(join(this.#o.dir, s.name));
  }

  /** Best-effort removal: a leftover temporary name is harmless (the next build truncates it). */
  #removeTemp(path: string): void {
    try {
      this.#fs.unlink(path);
    } catch {
      // ignored on purpose
    }
  }

  #unlinkQuietly(path: string): void {
    try {
      this.#fs.unlink(path);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
}
