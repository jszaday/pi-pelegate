// Shared helpers of the change-journal probes (issue #243): framed records with a resynchronising
// scanner, counted and delay-injected file calls, and small statistics. Throwaway design evidence, not
// product code: nothing here is imported by packages/. Run with a Node that strips types (22.18+ or 24+).
import fs from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";

/** Frame layout: magic (4) | payload length u32 LE (4) | crc32 of length bytes then payload u32 LE (4) | payload. */
export const MAGIC = Buffer.from([0x4a, 0x4e, 0x4c, 0x31]);
export const HEADER = 12;
export const MAX_PAYLOAD = 65_536;

export function frame(payload: Buffer): Buffer {
  const out = Buffer.alloc(HEADER + payload.length);
  MAGIC.copy(out, 0);
  out.writeUInt32LE(payload.length, 4);
  out.writeUInt32LE(crc32(payload, crc32(out.subarray(4, 8))), 8);
  payload.copy(out, HEADER);
  return out;
}

export interface Scan {
  /** Payloads of the valid frames, in file order. */
  records: Buffer[];
  /** Bytes consumed: the next scan starts here. An incomplete tail frame is left unconsumed. */
  consumed: number;
  /** Bytes passed over because they were not part of a valid frame. */
  skipped: number;
  /** Times the scanner had to look for the next magic after a bad or missing frame. */
  resyncs: number;
}

/**
 * Parse frames from buf. A bad frame (no magic, absurd length, checksum mismatch) is skipped by searching for
 * the next magic starting one byte after the bad position, never by trusting its claimed length, so a torn or
 * overlapped record costs only itself. A frame that runs past the end of buf is incomplete: wait for more.
 */
export function scan(buf: Buffer): Scan {
  const records: Buffer[] = [];
  let pos = 0;
  let skipped = 0;
  let resyncs = 0;
  while (pos + HEADER <= buf.length) {
    if (buf.compare(MAGIC, 0, 4, pos, pos + 4) === 0) {
      const len = buf.readUInt32LE(pos + 4);
      if (len <= MAX_PAYLOAD) {
        if (pos + HEADER + len > buf.length) break;
        const payload = buf.subarray(pos + HEADER, pos + HEADER + len);
        if (buf.readUInt32LE(pos + 8) === crc32(payload, crc32(buf.subarray(pos + 4, pos + 8)))) {
          records.push(payload);
          pos += HEADER + len;
          continue;
        }
      }
    }
    resyncs++;
    const next = buf.indexOf(MAGIC, pos + 1);
    if (next < 0) {
      // Keep a possible partial magic at the very end for the next scan.
      const keep = Math.max(pos + 1, buf.length - (MAGIC.length - 1));
      skipped += keep - pos;
      pos = keep;
      break;
    }
    skipped += next - pos;
    pos = next;
  }
  return { records, consumed: pos, skipped, resyncs };
}

/** Deterministic payload for (writer, seq): 8 id bytes then a pseudo-random body; every 7th embeds the magic. */
export function payloadFor(writer: number, seq: number): Buffer {
  let h = (Math.imul(writer + 1, 0x9e3779b1) ^ Math.imul(seq + 1, 0x85ebca6b)) >>> 0;
  const bodyLen = 24 + (h % 48);
  const out = Buffer.alloc(8 + bodyLen);
  out.writeUInt32LE(writer, 0);
  out.writeUInt32LE(seq, 4);
  for (let i = 8; i < out.length; i++) {
    h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
    out[i] = h >>> 24;
  }
  if (seq % 7 === 0) MAGIC.copy(out, 8 + (seq % 16));
  return out;
}

export const idOf = (payload: Buffer): string =>
  `${payload.readUInt32LE(0)}:${payload.readUInt32LE(4)}`;

// ---- delayed and counted file calls ----

const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** Synchronous sleep; fractional milliseconds allowed. */
export function sleepMs(ms: number): void {
  if (ms > 0) Atomics.wait(sleeper, 0, 0, ms);
}

/** Counted file calls with an optional synchronous delay on the metadata ones (the network-filesystem shape). */
export class Io {
  delayMs = 0;
  counts: Record<string, number> = {};
  private tick(name: string, metadata: boolean): void {
    this.counts[name] = (this.counts[name] ?? 0) + 1;
    if (metadata) sleepMs(this.delayMs);
  }
  resetCounts(): Record<string, number> {
    const old = this.counts;
    this.counts = {};
    return old;
  }
  statSync(p: string): fs.Stats {
    this.tick("stat", true);
    return fs.statSync(p);
  }
  statSyncBig(p: string): fs.BigIntStats {
    this.tick("stat", true);
    return fs.statSync(p, { bigint: true });
  }
  fstatSync(fd: number): fs.Stats {
    this.tick("fstat", true);
    return fs.fstatSync(fd);
  }
  openSync(p: string, flags: string | number): number {
    this.tick("open", true);
    return fs.openSync(p, flags);
  }
  closeSync(fd: number): void {
    this.tick("close", true);
    fs.closeSync(fd);
  }
  readdirSync(p: string): string[] {
    this.tick("readdir", true);
    return fs.readdirSync(p);
  }
  mkdirSync(p: string): void {
    this.tick("mkdir", true);
    fs.mkdirSync(p);
  }
  rmdirSync(p: string): void {
    this.tick("rmdir", true);
    fs.rmdirSync(p);
  }
  unlinkSync(p: string): void {
    this.tick("unlink", true);
    fs.unlinkSync(p);
  }
  renameSync(a: string, b: string): void {
    this.tick("rename", true);
    fs.renameSync(a, b);
  }
  linkSync(a: string, b: string): void {
    this.tick("link", true);
    fs.linkSync(a, b);
  }
  /** Data calls are counted but not delayed. */
  readSync(fd: number, buf: Buffer, off: number, len: number, pos: number): number {
    this.tick("read", false);
    return fs.readSync(fd, buf, off, len, pos);
  }
  writeSync(fd: number, buf: Buffer, off: number, len: number, pos: number | null): number {
    this.tick("write", false);
    return fs.writeSync(fd, buf, off, len, pos);
  }
}

/** Read exactly len bytes at pos (looping over short reads); returns what the file had. */
export function readFull(io: Io, fd: number, pos: number, len: number): Buffer {
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const n = io.readSync(fd, buf, got, len - got, pos + got);
    if (n === 0) break;
    got += n;
  }
  return got === len ? buf : buf.subarray(0, got);
}

// ---- statistics and reporting ----

export interface Spread {
  med: number;
  min: number;
  max: number;
}
export function spread(values: number[]): Spread {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const med = s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  return { med, min: s[0]!, max: s[s.length - 1]! };
}
export const fmt = (s: Spread, digits = 1): string =>
  `${s.med.toFixed(digits)} (${s.min.toFixed(digits)}..${s.max.toFixed(digits)})`;
export const hr = (): number => Number(process.hrtime.bigint()) / 1e6;
export const load = (): string =>
  loadavg()
    .map((n) => n.toFixed(1))
    .join(" ");
export const header = (title: string): void => {
  console.log(`## ${title}`);
  console.log(`node ${process.version}; load before: ${load()}`);
};
export const REPS = 5;

/**
 * The scratch directory of a probe: the given path (created if missing, kept) or, with none, a fresh
 * directory under the system temp directory that is removed when the process exits.
 */
export function workDir(arg: string | undefined): string {
  if (arg !== undefined) {
    fs.mkdirSync(arg, { recursive: true });
    return arg;
  }
  const dir = fs.mkdtempSync(join(tmpdir(), "journal-probe-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
