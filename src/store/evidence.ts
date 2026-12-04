// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: evidence is a flat immutable snapshot store keyed by id (no project assignments or semantic evidence reservations), limits come from evidence.* settings, and `result:<label>#<n>` refs resolve through an injected source.

import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { UUID_PATTERN } from "../kinds/common.ts";
import { parseResultRef } from "../kinds/result-ref.ts";
import type { Clock, IdGen, Logger } from "../ports/runtime.ts";
import type {
  EvidenceItem,
  EvidencePage,
  EvidencePageRequest,
  EvidenceStore,
} from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import {
  PRIVATE_DIR_MODE,
  readBoundedRegularFile,
  realpathAllowingMissing,
  sweepStaleTemporaryFiles,
  writeFileAtomically,
} from "./fs-atomic.ts";
import { isNotFound } from "./paths.ts";

const NEWLINE = 0x0a; // pelegate-protocol: line feed byte
const META_FILE = "meta.json";
const CONTENT_FILE = "content";
const ID = new RegExp(UUID_PATTERN);
const UTF8_CONTINUATION_MASK = 0xc0; // pelegate-protocol: UTF-8 continuation-byte test, high two bits
const UTF8_CONTINUATION = 0x80; // pelegate-protocol: UTF-8 continuation-byte prefix 10xxxxxx
/** Longest evidence name kept; longer names are cut (the id keeps snapshots distinct). */
const NAME_MAX_CHARS = 100; // pelegate-protocol: display-name length, stored in meta.json

const MetaSchema = Type.Object(
  {
    id: Type.String({ pattern: UUID_PATTERN }),
    name: Type.String({ minLength: 1 }),
    sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    bytes: Type.Integer({ minimum: 0 }),
    createdAt: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

/** Text of a settled result, found by `result:<label>#<n>`; supplied by the mailbox side. */
export type ResultTextSource = (ref: string) => { text: string; createdAt: number } | undefined;

/** `EvidenceStore.trim`'s plan plus `keepNewerThan` (epoch ms): the cutoff `collect` uses. */
// Pending: `keepNewerThan` belongs in the plan of `EvidenceStore.trim` in src/ports/store.ts; this type then goes.
export interface EvidenceTrimPlan {
  protected: ReadonlySet<string>;
  settledAt: ReadonlyMap<string, number>;
  keepNewerThan: number;
}

export interface FileEvidenceStoreOptions {
  /** Directory holding one subdirectory per snapshot. */
  root: string;
  settings: () => Settings;
  clock: Clock;
  ids: IdGen;
  /** Lets `get` and `readPage` accept `result:<label>#<n>` as an id. */
  resultText?: ResultTextSource;
  /** Receives a warning when collection refuses an entry that is not a plain snapshot directory. */
  logger?: Logger;
}

export class FileEvidenceStore implements EvidenceStore {
  readonly #o: FileEvidenceStoreOptions;
  /** The root as a real path, resolved once so containment checks compare real paths. */
  readonly #root: string;

  constructor(options: FileEvidenceStoreOptions) {
    this.#o = options;
    this.#root = realpathAllowingMissing(options.root);
  }

  async snapshotFile(path: string, signal?: AbortSignal): Promise<EvidenceItem> {
    signal?.throwIfAborted();
    const limit = this.#o.settings().evidence.snapshotMaxBytes;
    let real: string;
    try {
      real = realpathSync(path);
    } catch (error) {
      throw new Error(
        `Cannot snapshot ${path}: ${(error as Error).message}; check the path exists and is readable`,
        { cause: error },
      );
    }
    const { bytes } = readBoundedRegularFile(real, limit);
    signal?.throwIfAborted();
    return this.#store(safeName(basename(real)), bytes, path);
  }

  async putText(name: string, content: string): Promise<EvidenceItem> {
    const bytes = Buffer.from(content, "utf8");
    const limit = this.#o.settings().evidence.snapshotMaxBytes;
    if (bytes.length > limit)
      throw new Error(
        `Evidence "${name}" is ${bytes.length} bytes, over the evidence.snapshotMaxBytes limit of ${limit}; shorten it or raise evidence.snapshotMaxBytes`,
      );
    return this.#store(safeName(name), bytes, name);
  }

  #store(name: string, bytes: Buffer, source: string): EvidenceItem {
    assertText(bytes, source);
    const id = this.#o.ids.uuid();
    const directory = join(this.#root, id);
    mkdirSync(directory, { recursive: true, mode: PRIVATE_DIR_MODE });
    const item: EvidenceItem = {
      id,
      name,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
      createdAt: this.#o.clock.now(),
    };
    // Content first: meta.json is the commit point, so a half-written snapshot is invisible.
    writeFileAtomically(join(directory, CONTENT_FILE), bytes.toString("utf8"));
    writeFileAtomically(join(directory, META_FILE), JSON.stringify(item));
    return item;
  }

  async get(id: string): Promise<EvidenceItem | undefined> {
    const result = this.#result(id);
    if (result) return result.item;
    return this.#readMeta(id);
  }

  async readPage(
    id: string,
    request: EvidencePageRequest,
    signal?: AbortSignal,
  ): Promise<EvidencePage> {
    signal?.throwIfAborted();
    const result = this.#result(id);
    let item: EvidenceItem;
    let bytes: Buffer;
    if (result) {
      ({ item, bytes } = result);
    } else {
      const meta = this.#readMeta(id);
      if (!meta)
        throw new Error(
          `Evidence ${JSON.stringify(id)} was not found; it may have been collected, so ask the sender to attach it again`,
        );
      item = meta;
      bytes = readBoundedRegularFile(join(this.#root, id, CONTENT_FILE), meta.bytes).bytes;
      if (createHash("sha256").update(bytes).digest("hex") !== meta.sha256)
        throw new Error(
          `Evidence ${id} failed its integrity check (content does not match its sha256); discard it and attach the file again`,
        );
    }
    signal?.throwIfAborted();
    const { evidence } = this.#o.settings();
    return page(
      item,
      bytes,
      request,
      evidence.readMaxBytes - evidence.continuationReserve,
      evidence.readMaxLines,
    );
  }

  async collect(
    olderThan: number,
    referenced: ReadonlySet<string>,
  ): Promise<{ removed: string[] }> {
    const removed: string[] = [];
    let names: string[];
    try {
      names = readdirSync(this.#root);
    } catch (error) {
      if (isNotFound(error)) return { removed };
      throw error;
    }
    for (const name of names) {
      if (!ID.test(name)) continue;
      const directory = join(this.#root, name);
      if (!this.#isPlainSnapshotDirectory(directory)) continue;
      if (referenced.has(name)) {
        sweepStaleTemporaryFiles(directory, olderThan);
        continue;
      }
      let createdAt: number;
      try {
        const meta = this.#readMeta(name);
        // A directory without readable meta is an unfinished or corrupt snapshot: age by mtime.
        createdAt = meta ? meta.createdAt : statSync(directory).mtimeMs;
      } catch (error) {
        if (isNotFound(error)) continue;
        createdAt = statSync(directory).mtimeMs;
      }
      if (createdAt >= olderThan) {
        sweepStaleTemporaryFiles(directory, olderThan);
        continue;
      }
      rmSync(directory, { recursive: true, force: true });
      removed.push(name);
    }
    return { removed };
  }

  async trim(
    maxBytes: number,
    plan: EvidenceTrimPlan,
  ): Promise<{ removed: string[]; bytes: number }> {
    const removed: string[] = [];
    let names: string[];
    try {
      names = readdirSync(this.#root);
    } catch (error) {
      if (isNotFound(error)) return { removed, bytes: 0 };
      throw error;
    }
    const snapshots: { name: string; bytes: number; createdAt: number }[] = [];
    let total = 0;
    for (const name of names) {
      if (!ID.test(name)) continue;
      const directory = join(this.#root, name);
      if (!this.#isPlainSnapshotDirectory(directory)) continue;
      let createdAt: number;
      let bytes: number;
      try {
        const meta = this.#readMeta(name);
        createdAt = meta ? meta.createdAt : statSync(directory).mtimeMs;
        bytes = directoryBytes(directory);
      } catch (error) {
        if (isNotFound(error)) continue;
        // Unreadable meta: age by mtime, as `collect` does.
        createdAt = statSync(directory).mtimeMs;
        bytes = directoryBytes(directory);
      }
      total += bytes;
      // An unreferenced snapshot younger than `keepNewerThan` may be about to be named by a record
      // its writer has not yet saved (a child writes the snapshot, then the record), so it stays.
      const inFlight = !plan.settledAt.has(name) && createdAt >= plan.keepNewerThan;
      if (!plan.protected.has(name) && !inFlight) snapshots.push({ name, bytes, createdAt });
    }
    // Unreferenced snapshots (no settle time) go first; the rest by when their newest mailbox settled.
    const settled = (name: string) => plan.settledAt.get(name) ?? Number.MIN_SAFE_INTEGER;
    snapshots.sort(
      (a, b) =>
        settled(a.name) - settled(b.name) ||
        a.createdAt - b.createdAt ||
        a.name.localeCompare(b.name),
    );
    for (const snapshot of snapshots) {
      if (total <= maxBytes) break;
      rmSync(join(this.#root, snapshot.name), { recursive: true, force: true });
      removed.push(snapshot.name);
      total -= snapshot.bytes;
    }
    return { removed, bytes: total };
  }

  /** False, with a warning, for a symlink or anything whose real path is not directly under the root. */
  #isPlainSnapshotDirectory(directory: string): boolean {
    try {
      if (lstatSync(directory).isDirectory() && realpathSync(directory) === directory) return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
    this.#o.logger?.warn(
      `evidence collection skipped ${directory}: it is a symbolic link or resolves outside the evidence root ${this.#root}; remove it by hand after checking where it points`,
    );
    return false;
  }

  #readMeta(id: string): EvidenceItem | undefined {
    if (!ID.test(id)) return undefined;
    const file = join(this.#root, id, META_FILE);
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw new Error(
        `Evidence metadata ${file} is unreadable (${(error as Error).message}); remove the directory ${join(this.#root, id)} and attach the file again`,
        { cause: error },
      );
    }
    if (!Value.Check(MetaSchema, value) || value.id !== id)
      throw new Error(
        `Evidence metadata ${file} is malformed; remove the directory ${join(this.#root, id)} and attach the file again`,
      );
    return value as EvidenceItem;
  }

  #result(id: string): { item: EvidenceItem; bytes: Buffer } | undefined {
    if (!this.#o.resultText || !parseResultRef(id)) return undefined;
    const found = this.#o.resultText(id);
    if (!found) return undefined;
    const bytes = Buffer.from(found.text, "utf8");
    return {
      bytes,
      item: {
        id,
        name: id,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
        createdAt: found.createdAt,
      },
    };
  }
}

/** Sum of the sizes of the regular files directly inside a snapshot directory. */
function directoryBytes(directory: string): number {
  let total = 0;
  for (const name of readdirSync(directory)) {
    try {
      const info = lstatSync(join(directory, name));
      if (info.isFile()) total += info.size;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  return total;
}

function safeName(name: string): string {
  const cleaned = basename(name)
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, NAME_MAX_CHARS);
  return cleaned || "evidence.txt";
}

function assertText(bytes: Buffer, source: string): void {
  try {
    if (bytes.includes(0)) throw new Error("contains a NUL byte");
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Error(
      `Evidence ${JSON.stringify(source)} is not UTF-8 text (${(error as Error).message}); only text files can be stored, so convert it or attach a text excerpt`,
      { cause: error },
    );
  }
}

const isContinuation = (byte: number) => (byte & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION;

/** Cut a page of whole lines out of `bytes`, or part of one oversized line at a character edge. */
function page(
  item: EvidenceItem,
  bytes: Buffer,
  request: EvidencePageRequest,
  maxBytes: number,
  maxLines: number,
): EvidencePage {
  const limit = Math.min(request.limit ?? maxLines, maxLines);
  if (!(limit >= 1))
    throw new Error(`limit must be at least 1, got ${request.limit}; pass a positive line count`);
  let start = 0;
  let firstLine = 1;
  if (request.byteOffset !== undefined) {
    if (
      !Number.isInteger(request.byteOffset) ||
      request.byteOffset < 0 ||
      request.byteOffset > bytes.length
    )
      throw new Error(
        `byteOffset ${request.byteOffset} is outside the evidence (0..${bytes.length}); pass the nextByteOffset of the previous page`,
      );
    start = request.byteOffset;
    if (start < bytes.length && isContinuation(bytes[start]!))
      throw new Error(
        `byteOffset ${start} falls inside a multi-byte UTF-8 character; pass the nextByteOffset of the previous page, which always lands on a character boundary`,
      );
    firstLine = 1 + countNewlines(bytes, 0, start);
  } else {
    const offset = request.offset ?? 1;
    if (!Number.isInteger(offset) || offset < 1)
      throw new Error(`offset must be a positive line number, got ${offset}; lines start at 1`);
    while (firstLine < offset && start < bytes.length) {
      const nl = bytes.indexOf(NEWLINE, start);
      if (nl < 0) {
        start = bytes.length;
        break;
      }
      start = nl + 1;
      firstLine++;
    }
    if (firstLine < offset || (start >= bytes.length && bytes.length > 0 && offset > 1))
      throw new Error(
        `offset ${offset} is past the last line of the evidence (${firstLine - 1} lines); use a smaller offset`,
      );
  }
  let end = start;
  let lines = 0;
  while (end < bytes.length && lines < limit) {
    const nl = bytes.indexOf(NEWLINE, end);
    const lineEnd = nl < 0 ? bytes.length : nl + 1;
    if (lineEnd - start > maxBytes) {
      if (lines === 0) {
        // One line exceeds the byte budget: return as much as fits, ending on a character edge.
        end = start + maxBytes;
        while (end > start && end < bytes.length && isContinuation(bytes[end]!)) end--;
        if (end === start) {
          end = start + 1;
          while (end < bytes.length && isContinuation(bytes[end]!)) end++;
        }
        lines = 1;
      }
      break;
    }
    end = lineEnd;
    lines++;
  }
  const text = bytes.subarray(start, end).toString("utf8");
  return {
    item,
    text,
    firstLine,
    lineCount: lines,
    ...(end < bytes.length ? { nextByteOffset: end } : {}),
    truncated: end < bytes.length,
  };
}

function countNewlines(bytes: Buffer, from: number, to: number): number {
  let count = 0;
  for (
    let at = bytes.indexOf(NEWLINE, from);
    at >= 0 && at < to;
    at = bytes.indexOf(NEWLINE, at + 1)
  )
    count++;
  return count;
}
