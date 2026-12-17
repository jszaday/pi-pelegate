// The tail reader of one series (design-mailbox-journal.md sections 5.4 and 5.5): a cursor of
// (segment, byte offset), frames decoded from the cursor to the end of the file, mid-file
// resynchronisation, a bounded wait for a torn tail, and the drain-then-switch step across a
// rotation. A gap means "discard the cursor and run the reconcile scan"; the reader reports gaps
// and never repairs them. Nothing calls this yet (slice 7 wires it).
import { join } from "node:path";
import { isNotFound, nodeJournalFs, type JournalFs } from "./fs.ts";
import {
  decodeFrame,
  findNextFrame,
  parseHeader,
  parseJsonObject,
  parseSegmentName,
  segmentName,
} from "./format.ts";

export interface Cursor {
  segment: number;
  offset: number;
}

export type GapReason =
  /** Bytes skipped between two valid frames, or a checksummed frame that is not a JSON object. */
  | "corrupt"
  /** A tail still incomplete or invalid after `tailReopenAttempts` passes, or at the end of a closed segment. */
  | "torn-tail"
  /** The cursor's segment is gone (deleted or compacted). */
  | "missing-segment"
  | "offset-beyond-end"
  /** The segment's header names another epoch: the journal was reset or reformatted under the reader. */
  | "epoch"
  /** The segment's header names another host, series or segment number than its place says. */
  | "identity"
  /** The header is missing, unreadable or malformed. */
  | "header"
  /** The header's format major is not the one this build reads. */
  | "version";

export interface Gap {
  reason: GapReason;
  segment: number;
  offset: number;
  /** Bytes the reader skipped, when it kept reading afterwards. */
  skippedBytes?: number;
  message: string;
}

export interface ReadFrame {
  segment: number;
  /** Offset of the frame; with the host and series it identifies a notice. */
  offset: number;
  body: Record<string, unknown>;
}

export interface PollResult {
  frames: ReadFrame[];
  gaps: Gap[];
  /** The cursor was discarded (every gap except `corrupt` and `torn-tail`): call `resume` after the reconcile scan. */
  discarded: boolean;
}

export interface ReaderOptions {
  /** The series directory, `<journal>/<epoch>/<host>/<series>`. */
  dir: string;
  /** The epoch, host and series this reader expects every header to name. */
  epoch: string;
  host: string;
  series: string;
  limits: {
    /** journal.frameMaxBytes */
    frameMaxBytes: number;
    /** journal.tailReopenAttempts */
    tailReopenAttempts: number;
  };
  fs?: JournalFs;
  /** Resume here instead of from byte 0 of the lowest segment. */
  cursor?: Cursor;
}

type Drain = { kind: "end" } | { kind: "torn"; at: number; size: number } | { kind: "fatal" };

export class SeriesReader {
  readonly #o: ReaderOptions;
  readonly #fs: JournalFs;
  #cursor: Cursor | undefined;
  #discarded = false;
  /** The tail seen torn on the last pass: same place and same size means no progress. */
  #torn: { segment: number; at: number; size: number; passes: number } | undefined;

  constructor(o: ReaderOptions) {
    this.#o = o;
    this.#fs = o.fs ?? nodeJournalFs;
    this.#cursor = o.cursor && { ...o.cursor };
  }

  get discarded(): boolean {
    return this.#discarded;
  }

  cursor(): Cursor | undefined {
    return this.#cursor && { ...this.#cursor };
  }

  /** Continue from `cursor` (typically a recorded end after a reconcile scan), or from the start when undefined. */
  resume(cursor?: Cursor): void {
    this.#cursor = cursor && { ...cursor };
    this.#discarded = false;
    this.#torn = undefined;
  }

  /** The end of the newest segment now: where a reader resumes after a reconcile scan, past any torn bytes. */
  recordedEnd(): Cursor | undefined {
    const last = this.#segments().at(-1);
    if (last === undefined) return undefined;
    let fd: number;
    try {
      fd = this.#fs.openRead(this.#path(last));
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    try {
      return { segment: last, offset: this.#fs.size(fd) };
    } finally {
      this.#fs.close(fd);
    }
  }

  /**
   * One pass: every complete frame from the cursor on, across rotations. Rotation-safe order at the
   * end of segment N: (1) check whether N+1 exists, (2) if it does, drain N again on a fresh open,
   * (3) only then switch to N+1. The writer appends its last notice to N before it publishes N+1,
   * so a notice appended after the first drain is found by the second.
   */
  poll(): PollResult {
    const out: PollResult = { frames: [], gaps: [], discarded: this.#discarded };
    if (this.#discarded) return out;
    if (this.#cursor === undefined) {
      const first = this.#segments()[0];
      if (first === undefined) return out;
      this.#cursor = { segment: first, offset: 0 };
    }
    for (;;) {
      const segment: number = this.#cursor.segment;
      const first = this.#drain(this.#cursor, out);
      if (first.kind === "fatal") break;
      if (!this.#exists(segment + 1)) {
        if (first.kind === "torn") this.#waitOnTail(segment, first, out);
        break;
      }
      const again = this.#drain(this.#cursor, out);
      if (again.kind === "fatal") break;
      if (again.kind === "torn") {
        // A closed segment never changes again, so its torn tail is final.
        this.#gapToEnd(segment, again, out);
      }
      this.#torn = undefined;
      this.#cursor = { segment: segment + 1, offset: 0 };
    }
    out.discarded = this.#discarded;
    return out;
  }

  #path(n: number): string {
    return join(this.#o.dir, segmentName(n));
  }

  #segments(): number[] {
    let names: string[];
    try {
      names = this.#fs.list(this.#o.dir);
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    return names
      .map(parseSegmentName)
      .filter((n): n is number => n !== undefined)
      .sort((a, b) => a - b);
  }

  #exists(n: number): boolean {
    try {
      this.#fs.statSize(this.#path(n));
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  #fatal(out: PollResult, gap: Gap): Drain {
    out.gaps.push(gap);
    this.#discarded = true;
    return { kind: "fatal" };
  }

  /** The tail is incomplete or invalid and nothing follows: wait for the writer, a bounded number of passes. */
  #waitOnTail(segment: number, torn: { at: number; size: number }, out: PollResult): void {
    const prev = this.#torn;
    const same = prev && prev.segment === segment && prev.at === torn.at && prev.size === torn.size;
    const passes = same ? prev.passes + 1 : 1;
    if (passes < this.#o.limits.tailReopenAttempts) {
      this.#torn = { segment, at: torn.at, size: torn.size, passes };
      return;
    }
    this.#torn = undefined;
    if (torn.at === 0) {
      this.#fatal(out, {
        reason: "header",
        segment,
        offset: 0,
        message: `Journal segment ${segmentName(segment)} has no readable header after ${passes} passes. Run the reconcile scan and resume from the recorded end.`,
      });
      return;
    }
    this.#gapToEnd(segment, { at: torn.at, size: torn.size }, out);
  }

  /** Reports the torn tail as a gap and moves the cursor past it, so it is paid once. */
  #gapToEnd(segment: number, torn: { at: number; size: number }, out: PollResult): void {
    out.gaps.push({
      reason: "torn-tail",
      segment,
      offset: torn.at,
      skippedBytes: torn.size - torn.at,
      message: `Journal segment ${segmentName(segment)} ends in ${torn.size - torn.at} bytes that never became a valid frame (a dead writer or a partial copy). Run the reconcile scan; the reader moves past them.`,
    });
    this.#cursor = { segment, offset: torn.size };
  }

  /** Reads `cur` from its offset to the current end of the file on a fresh open and emits what decodes. */
  #drain(cur: Cursor, out: PollResult): Drain {
    const { frameMaxBytes } = this.#o.limits;
    let fd: number;
    try {
      fd = this.#fs.openRead(this.#path(cur.segment));
    } catch (error) {
      if (!isNotFound(error)) throw error;
      return this.#fatal(out, {
        reason: "missing-segment",
        segment: cur.segment,
        offset: cur.offset,
        message: `Journal segment ${segmentName(cur.segment)} is gone (compacted or removed) before the reader reached its end. Run the reconcile scan and resume from the recorded end.`,
      });
    }
    let buf: Buffer;
    let size: number;
    try {
      size = this.#fs.size(fd);
      if (cur.offset > size) {
        return this.#fatal(out, {
          reason: "offset-beyond-end",
          segment: cur.segment,
          offset: cur.offset,
          message: `The reader's offset ${cur.offset} is past the end (${size} bytes) of journal segment ${segmentName(cur.segment)}: the file was replaced or truncated. Run the reconcile scan and resume from the recorded end.`,
        });
      }
      buf = Buffer.alloc(size - cur.offset);
      let got = 0;
      while (got < buf.length) {
        const n = this.#fs.read(fd, buf.subarray(got), cur.offset + got);
        if (n <= 0) break;
        got += n;
      }
      buf = buf.subarray(0, got);
      size = cur.offset + got;
    } finally {
      this.#fs.close(fd);
    }

    let pos = 0;
    while (pos < buf.length) {
      const abs = cur.offset + pos;
      const dec = decodeFrame(buf, pos, frameMaxBytes);
      if (dec.kind === "frame") {
        if (abs === 0) {
          const bad = this.#checkHeader(cur.segment, dec.body, out);
          if (bad) return bad;
        } else {
          const body = parseJsonObject(dec.body);
          if (body) out.frames.push({ segment: cur.segment, offset: abs, body });
          else {
            out.gaps.push({
              reason: "corrupt",
              segment: cur.segment,
              offset: abs,
              skippedBytes: dec.next - pos,
              message: `A checksummed journal frame at offset ${abs} of ${segmentName(cur.segment)} is not a JSON object. Run the reconcile scan.`,
            });
          }
        }
        pos = dec.next;
        continue;
      }
      // A bad or incomplete frame: a later valid frame means it was skipped mid-file, none means a tail.
      const next = abs === 0 ? undefined : findNextFrame(buf, pos + 1, frameMaxBytes);
      if (next === undefined) {
        this.#cursor = { segment: cur.segment, offset: abs };
        return { kind: "torn", at: abs, size };
      }
      out.gaps.push({
        reason: "corrupt",
        segment: cur.segment,
        offset: abs,
        skippedBytes: next - pos,
        message: `${next - pos} bytes at offset ${abs} of journal segment ${segmentName(cur.segment)} are not a valid frame; the reader resynchronised at the next one. Run the reconcile scan.`,
      });
      pos = next;
    }
    this.#cursor = { segment: cur.segment, offset: cur.offset + pos };
    return { kind: "end" };
  }

  #checkHeader(segment: number, body: Uint8Array, out: PollResult): Drain | undefined {
    const parsed = parseHeader(body);
    const at = { segment, offset: 0 };
    if (!parsed.ok) {
      return this.#fatal(out, {
        ...at,
        reason: parsed.reason === "version" ? "version" : "header",
        message: `Journal segment ${segmentName(segment)}: ${parsed.message}. Run the reconcile scan${parsed.reason === "version" ? " after upgrading pelegate" : ""}.`,
      });
    }
    const h = parsed.header;
    if (h.epoch !== this.#o.epoch) {
      return this.#fatal(out, {
        ...at,
        reason: "epoch",
        message: `Journal segment ${segmentName(segment)} belongs to epoch ${h.epoch}, not ${this.#o.epoch}: the journal was reset under the reader. Run the reconcile scan and resume from the recorded end.`,
      });
    }
    if (h.host !== this.#o.host || h.series !== this.#o.series || h.segment !== segment) {
      return this.#fatal(out, {
        ...at,
        reason: "identity",
        message: `Journal segment ${segmentName(segment)} names host ${h.host}, series ${h.series}, segment ${h.segment}, not the ${this.#o.host}/${this.#o.series}/${segment} it was found as: it was copied or renamed. Run the reconcile scan.`,
      });
    }
    return undefined;
  }
}
