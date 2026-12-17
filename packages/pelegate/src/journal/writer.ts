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
const SEGMENT_MIN_FRAMES = 2; // pelegate-protocol: a segment holds at least its header and one notice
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

  private constructor(o: WriterOptions) {
    this.#o = o;
    this.#fs = o.fs ?? nodeJournalFs;
  }

  /** Creates the series directory and its first segment. */
  static open(o: WriterOptions): SeriesWriter {
    const { frameMaxBytes, segmentMaxBytes, retainedSegments, appendAttempts } = o.limits;
    if (segmentMaxBytes < SEGMENT_MIN_FRAMES * (FRAME_PREFIX_BYTES + frameMaxBytes)) {
      throw new JournalError(
        "bad-limits",
        `journal.segmentMaxBytes (${segmentMaxBytes}) cannot hold a header and one full notice of journal.frameMaxBytes (${frameMaxBytes}). Raise journal.segmentMaxBytes or lower journal.frameMaxBytes in the global pelegate settings.`,
      );
    }
    if (retainedSegments < SEGMENT_MIN_FRAMES || appendAttempts < 1) {
      throw new JournalError(
        "bad-limits",
        `journal.retainedSegments (${retainedSegments}) must be at least ${SEGMENT_MIN_FRAMES} (a reader drains the old segment after the next appears) and the append attempts (${appendAttempts}) at least 1. Fix the writer's limits.`,
      );
    }
    const w = new SeriesWriter(o);
    w.#fs.mkdir(o.dir);
    w.#publish(1);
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
    const frame = encodeFrame(encodeJsonBody(notice), this.#o.limits.frameMaxBytes);
    if (
      this.#size + frame.length > this.#o.limits.segmentMaxBytes &&
      this.#size > this.#headerBytes
    ) {
      this.#tryRotate();
    }
    const attempts = this.#o.limits.appendAttempts;
    for (let i = 0; i < attempts; i++) {
      const written = this.#fs.write(this.#fd, frame);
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

  close(): void {
    if (this.#fd >= 0) this.#fs.close(this.#fd);
    this.#fd = -1;
  }

  #tryRotate(): void {
    try {
      this.#publish(this.#segment + 1);
      this.#rotationFailing = false;
      this.#compact();
    } catch (error) {
      if (this.#rotationFailing) return;
      this.#rotationFailing = true;
      const reason = error instanceof Error ? error.message : String(error);
      this.#o.onIssue?.(
        `The journal could not start segment ${segmentName(this.#segment + 1)} (${reason}); notices keep going to ${segmentName(this.#segment)}, which grows past journal.segmentMaxBytes until rotation works. Free disk space or check the data root.`,
      );
    }
  }

  /**
   * Builds segment `n` under a temporary name with its fsynced header, publishes it with an
   * exclusive link, removes the temporary name, then switches to it. A reader that sees `n`
   * therefore finds a complete header, and every notice of `n - 1` was written before it.
   */
  #publish(n: number): void {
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
      if ((error as { code?: unknown } | null)?.code === "EEXIST") {
        throw new JournalError(
          "segment-exists",
          `Journal segment ${name} already exists in ${dir}, so another process appends to this series. A series has one writer: start a new series directory for this process.`,
        );
      }
      throw error;
    } finally {
      this.#unlinkQuietly(temp);
    }
    const fd = this.#fs.openAppend(final);
    if (this.#fd >= 0) this.#fs.close(this.#fd);
    this.#fd = fd;
    this.#segment = n;
    this.#size = header.length;
    this.#headerBytes = header.length;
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

  #unlinkQuietly(path: string): void {
    try {
      this.#fs.unlink(path);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
}
