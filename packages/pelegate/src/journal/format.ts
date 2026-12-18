// The change-journal wire format (docs/design-mailbox-journal.md section 5.1): pure functions over
// byte buffers, no file system. A segment is a header frame followed by notice frames. A frame is
// two magic bytes, a four-byte little-endian body length, a four-byte CRC-32 of the body and the
// body, which is compact UTF-8 JSON. Every constant here is part of the format and is annotated
// as a protocol constant; everything tunable is in the `journal` settings section.
import { crc32 } from "node:zlib";
import { JournalError } from "./errors.ts";

const MAGIC_0 = 0xd3; // pelegate-protocol: first magic byte of a frame
const MAGIC_1 = 0x4a; // pelegate-protocol: second magic byte of a frame
const LENGTH_OFFSET = 2; // pelegate-protocol: the length field follows the two magic bytes
const CRC_OFFSET = 6; // pelegate-protocol: the CRC field follows the four-byte length
/** Bytes before a frame's body: magic (2), length (4), CRC-32 (4). */
export const FRAME_PREFIX_BYTES = 10; // pelegate-protocol: size of the frame prefix
/** Format version. A reader of major M refuses a segment of another major; minors add fields. */
export const FORMAT_MAJOR = 1; // pelegate-protocol: incompatible format changes bump this
export const FORMAT_MINOR = 0; // pelegate-protocol: compatible additions bump this
/**
 * Longest host, series or epoch identifier in bytes: they are directory names, and NAME_MAX of
 * common file systems counts bytes. Identifiers are ASCII (see `isIdentifier`), so a header of
 * three of them stays under the smallest frame cap with no JSON escaping.
 */
export const IDENTIFIER_MAX_BYTES = 255; // pelegate-protocol: NAME_MAX of common file systems
/** Longest host identifier in characters: shorter than the general identifier cap, so a host id stays a readable directory name. */
export const HOST_ID_MAX_CHARS = 64; // pelegate-protocol: the host id names the host's journal directory
/** What a host identifier must match; the one definition, used by the override, the migration and the lock. */
export const HOST_ID_PATTERN = `^[A-Za-z0-9][A-Za-z0-9._-]{0,${HOST_ID_MAX_CHARS - 1}}$`;
const HOST_ID_RE = new RegExp(HOST_ID_PATTERN);
/** The host-id rule in words, for every message that refuses one. */
export const HOST_ID_RULE = `must be 1 to ${HOST_ID_MAX_CHARS} characters of A-Z, a-z, 0-9, '.', '_' or '-', starting with a letter or digit`;
const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/; // pelegate-protocol: RFC 9562 UUID, versions 1 to 8, variant 10xx, lowercase
const SEGMENT_DIGITS = 12; // pelegate-protocol: zero-padded width of a segment number in its file name
const SEGMENT_SUFFIX = ".seg"; // pelegate-protocol: segment file name suffix
const SEGMENT_NAME = new RegExp(`^(\\d{${SEGMENT_DIGITS}})${SEGMENT_SUFFIX.replace(".", "\\.")}$`);

export type BadFrameReason = "magic" | "length" | "crc";

export type FrameDecode =
  /** A complete, checksummed frame; `next` is the offset just past it. */
  | { kind: "frame"; body: Uint8Array; next: number }
  /** Valid so far but cut short: a write in progress or a partial copy. */
  | { kind: "incomplete" }
  | { kind: "bad"; reason: BadFrameReason };

/**
 * Encodes one frame. A body over `frameMaxBytes` is an error here, so the writer never produces a
 * frame its readers would reject as oversized.
 */
export function encodeFrame(body: Uint8Array, frameMaxBytes: number): Uint8Array {
  if (body.length === 0) {
    throw new JournalError(
      "empty-frame",
      "A journal frame needs a non-empty body (a JSON object). Pass the notice object to append.",
    );
  }
  if (body.length > frameMaxBytes) {
    throw new JournalError(
      "frame-too-large",
      `A journal frame body of ${body.length} bytes is over journal.frameMaxBytes (${frameMaxBytes}), the largest body a reader accepts. Shorten the notice or raise journal.frameMaxBytes in the global pelegate settings.`,
    );
  }
  const out = Buffer.alloc(FRAME_PREFIX_BYTES + body.length);
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out.writeUInt32LE(body.length, LENGTH_OFFSET);
  out.writeUInt32LE(crc32(body), CRC_OFFSET);
  out.set(body, FRAME_PREFIX_BYTES);
  return out;
}

/**
 * Decodes the frame at `offset`. A claimed length over `frameMaxBytes` (or zero) is a bad frame,
 * never a request to read that much: a corrupt length costs at most one frame of bytes before its
 * checksum rejects it.
 */
export function decodeFrame(buf: Uint8Array, offset: number, frameMaxBytes: number): FrameDecode {
  const have = buf.length - offset;
  if (have <= 0) return { kind: "incomplete" };
  if (buf[offset] !== MAGIC_0) return { kind: "bad", reason: "magic" };
  if (have > 1 && buf[offset + 1] !== MAGIC_1) return { kind: "bad", reason: "magic" };
  if (have < FRAME_PREFIX_BYTES) return { kind: "incomplete" };
  const view = Buffer.from(buf.buffer, buf.byteOffset, buf.length);
  const length = view.readUInt32LE(offset + LENGTH_OFFSET);
  if (length === 0 || length > frameMaxBytes) return { kind: "bad", reason: "length" };
  if (have < FRAME_PREFIX_BYTES + length) return { kind: "incomplete" };
  const start = offset + FRAME_PREFIX_BYTES;
  const body = buf.subarray(start, start + length);
  if (crc32(body) !== view.readUInt32LE(offset + CRC_OFFSET)) return { kind: "bad", reason: "crc" };
  return { kind: "frame", body, next: start + length };
}

/**
 * Resynchronisation: the offset of the first frame at or after `from` whose magic, length and
 * checksum all validate, or undefined. A caller that failed a frame at `p` scans from `p + 1`
 * (the byte after the failed frame's magic), never from its claimed length.
 */
export function findNextFrame(
  buf: Uint8Array,
  from: number,
  frameMaxBytes: number,
): number | undefined {
  let at = from;
  while (at < buf.length) {
    const hit = buf.indexOf(MAGIC_0, at);
    if (hit < 0) return undefined;
    if (decodeFrame(buf, hit, frameMaxBytes).kind === "frame") return hit;
    at = hit + 1;
  }
  return undefined;
}

export interface SegmentHeader {
  major: number;
  minor: number;
  epoch: string;
  host: string;
  series: string;
  /** 1 for the first segment of a series. */
  segment: number;
  /** File name of the previous segment, or null for the first. */
  previous: string | null;
}

export function isIdentifier(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length > 0 &&
    v.length <= IDENTIFIER_MAX_BYTES &&
    v !== "." &&
    v !== ".." &&
    /^[A-Za-z0-9._-]+$/.test(v)
  );
}

export function isHostId(v: unknown): v is string {
  return typeof v === "string" && HOST_ID_RE.test(v);
}

/**
 * A journal run id: a lowercase RFC 9562 UUID of any version (1 to 8). The journal only compares
 * run ids for equality, so the version does not matter; the nil and max UUIDs are not accepted
 * because a real run never produces them.
 */
export function isRunId(v: unknown): v is string {
  return typeof v === "string" && RUN_ID_RE.test(v);
}

/** The recovery for a record kept under a host id this machine no longer uses (#256). */
export function staleHostRecovery(hostId: string, what: string): string {
  return `if host ${hostId} was this machine's earlier identifier (its state file was removed or PELEGATE_HOST_ID changed) or that host is gone, run \`pelegate journal forget-host ${hostId}\` (arrives with #256); until then remove ${what} by hand once no session on that host runs`;
}

export function segmentName(n: number): string {
  return `${String(n).padStart(SEGMENT_DIGITS, "0")}${SEGMENT_SUFFIX}`;
}

/** The number in a segment file name, or undefined for anything else (temporary files included). */
export function parseSegmentName(name: string): number | undefined {
  const m = SEGMENT_NAME.exec(name);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n >= 1 ? n : undefined;
}

export function makeHeader(
  id: { epoch: string; host: string; series: string },
  segment: number,
): SegmentHeader {
  for (const [field, value] of Object.entries(id)) {
    if (!isIdentifier(value)) {
      throw new JournalError(
        "bad-identity",
        `The journal ${field} ${JSON.stringify(value)} is not a usable directory name (1 to ${IDENTIFIER_MAX_BYTES} ASCII letters, digits, dots, hyphens or underscores). Use the host, series and epoch identifiers the journal layer generates.`,
      );
    }
  }
  return {
    major: FORMAT_MAJOR,
    minor: FORMAT_MINOR,
    ...id,
    segment,
    previous: segment > 1 ? segmentName(segment - 1) : null,
  };
}

export function encodeHeaderBody(h: SegmentHeader): Uint8Array {
  return Buffer.from(JSON.stringify(h), "utf8");
}

export type HeaderParse =
  | { ok: true; header: SegmentHeader }
  | { ok: false; reason: "version" | "malformed"; message: string };

/** Validates a header frame body. Unknown fields are ignored: that is how a minor version adds information. */
export function parseHeader(body: Uint8Array): HeaderParse {
  const v = parseJsonObject(body);
  const bad = (message: string): HeaderParse => ({ ok: false, reason: "malformed", message });
  if (!v) return bad("the header frame is not a JSON object");
  const { major, minor, epoch, host, series, segment, previous } = v;
  if (!Number.isInteger(major) || !Number.isInteger(minor)) {
    return bad("the header has no integer major and minor");
  }
  if ((major as number) !== FORMAT_MAJOR) {
    return {
      ok: false,
      reason: "version",
      message: `the segment is format major ${String(major)} and this build reads major ${FORMAT_MAJOR}; upgrade pelegate to read it`,
    };
  }
  if ((minor as number) < 0) return bad("the header minor is negative");
  if (!isIdentifier(epoch) || !isIdentifier(host) || !isIdentifier(series)) {
    return bad("the header epoch, host or series is not a usable identifier");
  }
  if (!Number.isInteger(segment) || (segment as number) < 1) {
    return bad("the header segment number is not a positive integer");
  }
  if (
    previous !== null &&
    (typeof previous !== "string" || parseSegmentName(previous) === undefined)
  ) {
    return bad("the header's previous segment is neither null nor a segment file name");
  }
  return {
    ok: true,
    header: {
      major: major as number,
      minor: minor as number,
      epoch,
      host,
      series,
      segment: segment as number,
      previous,
    },
  };
}

/** Compact UTF-8 JSON of an object, ready for `encodeFrame`. */
export function encodeJsonBody(value: Record<string, unknown>): Uint8Array {
  return Buffer.from(JSON.stringify(value), "utf8");
}

/** The body as a JSON object, or undefined when it is not valid UTF-8 JSON of an object. */
export function parseJsonObject(body: Uint8Array): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
