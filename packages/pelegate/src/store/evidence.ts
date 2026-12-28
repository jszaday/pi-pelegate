// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: evidence is a flat immutable snapshot store keyed by id (no project assignments or semantic evidence reservations), limits come from evidence.* settings, and `result:<label>#<n>` refs resolve through an injected source.

import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { lstat, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { tolerant } from "./tolerant.ts";
import { UUID_PATTERN } from "../kinds/patterns.ts";
import { parseResultRef } from "../kinds/result-ref.ts";
import type { Clock, IdGen, Logger } from "../ports/runtime.ts";
import type {
  EvidenceItem,
  EvidencePage,
  EvidencePageRequest,
  EvidenceRecheck,
  EvidenceStore,
} from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import {
  makeDirectoryDurable,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readBoundedRegularFile,
  realpathAllowingMissing,
  sweepStaleTemporaryFilesAsync,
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

/** The size index, beside the snapshot directories; its name never matches a snapshot id. */
const INDEX_FILE = ".size-index.json"; // pelegate-protocol: evidence size cache file name under the evidence root
const INDEX_VERSION = 1; // pelegate-protocol: format version of the evidence size cache
const INDEX_ENTRY_FIELDS = 3; // pelegate-protocol: [directory mtimeMs, bytes, createdAt] per snapshot in the size cache

/** What the index remembers about one complete snapshot. */
interface IndexEntry {
  mtimeMs: number;
  bytes: number;
  createdAt: number;
}

/** One snapshot found by `#inventory`; `cached` when its entry came from the index unchanged. */
interface Inventoried {
  name: string;
  directory: string;
  createdAt: number;
  bytes: number;
  cached: boolean;
}

const sameEntries = (a: ReadonlyMap<string, IndexEntry>, b: ReadonlyMap<string, IndexEntry>) =>
  a.size === b.size &&
  [...b].every(([name, e]) => {
    const o = a.get(name);
    return (
      o !== undefined &&
      o.mtimeMs === e.mtimeMs &&
      o.bytes === e.bytes &&
      o.createdAt === e.createdAt
    );
  });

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
    return this.storeText(name, content);
  }

  /**
   * `putText` for a caller that cannot wait, such as a queue listing. `maxBytes` is for a text with a
   * bound of its own, in place of `evidence.snapshotMaxBytes`.
   */
  storeText(name: string, content: string, maxBytes?: number): EvidenceItem {
    const bytes = Buffer.from(content, "utf8");
    const limit = maxBytes ?? this.#o.settings().evidence.snapshotMaxBytes;
    if (bytes.length > limit) {
      const bound =
        maxBytes === undefined
          ? `the evidence.snapshotMaxBytes limit of ${limit}; shorten it or raise evidence.snapshotMaxBytes`
          : `the limit of ${limit} bytes; shorten it`;
      throw new Error(`Evidence "${name}" is ${bytes.length} bytes, over ${bound}`);
    }
    return this.#store(safeName(name), bytes, name);
  }

  #store(name: string, bytes: Buffer, source: string): EvidenceItem {
    assertText(bytes, source);
    const id = this.#o.ids.uuid();
    const directory = join(this.#root, id);
    makeDirectoryDurable(directory, dirname(this.#root), PRIVATE_DIR_MODE);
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

  /** Whether the snapshot `id` can still be read; one with damaged metadata cannot. */
  has(id: string): boolean {
    try {
      return this.#readMeta(id) !== undefined;
    } catch {
      return false;
    }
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
    signal?: AbortSignal,
    recheck?: EvidenceRecheck,
  ): Promise<{ removed: string[] }> {
    const removed: string[] = [];
    const snapshots = await this.#inventory(signal);
    if (snapshots === undefined) return { removed };
    // Debris of the size index's own atomic write; the snapshots' debris is swept below.
    await sweepStaleTemporaryFilesAsync(this.#root, olderThan, signal);
    const doomed: Inventoried[] = [];
    for (const snapshot of snapshots) {
      signal?.throwIfAborted();
      // A snapshot unchanged since the index saw it holds no new temp file: creating one would have
      // moved the directory's mtime.
      if (referenced.has(snapshot.name) || snapshot.createdAt >= olderThan) {
        if (!snapshot.cached)
          await sweepStaleTemporaryFilesAsync(snapshot.directory, olderThan, signal);
        continue;
      }
      doomed.push(snapshot);
    }
    // `referenced` was read before this walk, and the walk yields: a record written meanwhile may now
    // name a snapshot it showed as unreferenced. Ask again, once, just before the removals.
    const fresh = doomed.length > 0 && recheck ? await recheck() : undefined;
    if (doomed.length > 0 && recheck && fresh === undefined) return { removed };
    for (const snapshot of doomed) {
      signal?.throwIfAborted();
      if (fresh?.referenced.has(snapshot.name)) continue;
      await rm(snapshot.directory, { recursive: true, force: true });
      removed.push(snapshot.name);
    }
    return { removed };
  }

  async trim(
    maxBytes: number,
    plan: Parameters<EvidenceStore["trim"]>[1],
    signal?: AbortSignal,
    recheck?: EvidenceRecheck,
  ): Promise<{ removed: string[]; bytes: number }> {
    const removed: string[] = [];
    const inventory = await this.#inventory(signal);
    if (inventory === undefined) return { removed, bytes: 0 };
    const snapshots: { name: string; bytes: number; createdAt: number }[] = [];
    let total = 0;
    for (const { name, bytes, createdAt } of inventory) {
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
    const chosen: typeof snapshots = [];
    let remaining = total;
    for (const snapshot of snapshots) {
      if (remaining <= maxBytes) break;
      chosen.push(snapshot);
      remaining -= snapshot.bytes;
    }
    // The plan was read before this walk, and the walk yields: ask again, once, just before the
    // removals, and keep what a record has since named (see `collect`).
    const fresh = chosen.length > 0 && recheck ? await recheck() : undefined;
    if (chosen.length > 0 && recheck && fresh === undefined) return { removed, bytes: total };
    for (const snapshot of chosen) {
      signal?.throwIfAborted();
      if (
        fresh &&
        (fresh.protected.has(snapshot.name) ||
          (fresh.referenced.has(snapshot.name) && !plan.settledAt.has(snapshot.name)))
      )
        continue;
      await rm(join(this.#root, snapshot.name), { recursive: true, force: true });
      removed.push(snapshot.name);
      total -= snapshot.bytes;
    }
    return { removed, bytes: total };
  }

  /**
   * Every plain snapshot directory with its creation time and size, or undefined when the root does
   * not exist. The size is the sum of the regular files directly inside the directory.
   *
   * A snapshot is immutable once its meta is written (content first, meta last), so the sizes live
   * in an index file that is a cache, never a record: one entry per complete snapshot, valid while
   * the directory's mtime equals the one recorded (adding, removing or replacing a file moves it). A
   * pass costs one directory listing and one `lstat` per snapshot instead of reading every meta and
   * listing every directory. An entry that is missing, stale (mtime moved), malformed or for a
   * snapshot that is gone is recomputed from disk or dropped; an index that is absent or unreadable
   * is rebuilt in full. A snapshot without readable meta (unfinished or corrupt) is never cached.
   * The index is rewritten atomically only when it changed, and a failed write is only a warning:
   * the next pass recomputes.
   */
  async #inventory(signal?: AbortSignal): Promise<Inventoried[] | undefined> {
    let names: string[];
    try {
      names = (await readdir(this.#root)).filter((name) => ID.test(name));
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    // The root was resolved at construction; one check per pass that it still is that real path.
    if ((await realpath(this.#root)) !== this.#root) {
      this.#o.logger?.warn(
        `evidence collection skipped ${this.#root}: it now resolves elsewhere; check the evidence directory and restart the session`,
      );
      return undefined;
    }
    const index = await this.#readIndex();
    const next = new Map<string, IndexEntry>();
    const found: Inventoried[] = [];
    for (const name of names) {
      signal?.throwIfAborted();
      const directory = join(this.#root, name);
      let info;
      try {
        info = await lstat(directory);
      } catch (error) {
        if (isNotFound(error)) continue;
        throw error;
      }
      if (!info.isDirectory()) {
        this.#o.logger?.warn(
          `evidence collection skipped ${directory}: it is a symbolic link or resolves outside the evidence root ${this.#root}; remove it by hand after checking where it points`,
        );
        continue;
      }
      const known = index.get(name);
      if (known !== undefined && known.mtimeMs === info.mtimeMs) {
        next.set(name, known);
        found.push({
          name,
          directory,
          createdAt: known.createdAt,
          bytes: known.bytes,
          cached: true,
        });
        continue;
      }
      let bytes: number;
      try {
        bytes = await directoryBytes(directory);
      } catch (error) {
        if (isNotFound(error)) continue;
        throw error;
      }
      let meta: EvidenceItem | undefined;
      try {
        meta = await this.#readMetaAsync(name);
      } catch (error) {
        if (isNotFound(error)) continue;
        // Unreadable or malformed meta: aged by mtime, as before, and not cached.
      }
      const createdAt = meta ? meta.createdAt : info.mtimeMs;
      // `info` was taken before the contents were read, so a change in between leaves the entry
      // looking stale and the next pass recomputes it.
      if (meta) next.set(name, { mtimeMs: info.mtimeMs, bytes, createdAt });
      found.push({ name, directory, createdAt, bytes, cached: false });
    }
    if (!sameEntries(index, next)) await this.#writeIndex(next);
    return found;
  }

  /** The index entries that are well formed; anything else (absent file, damage) is an empty index. */
  async #readIndex(): Promise<Map<string, IndexEntry>> {
    const entries = new Map<string, IndexEntry>();
    let value: unknown;
    try {
      value = JSON.parse(await readFile(join(this.#root, INDEX_FILE), "utf8"));
    } catch (error) {
      if (!isNotFound(error))
        this.#o.logger?.warn(
          `the evidence size index ${join(this.#root, INDEX_FILE)} is unreadable (${(error as Error).message}); it is rebuilt from the snapshots`,
        );
      return entries;
    }
    const stored = (value as { v?: unknown; entries?: unknown } | null)?.entries;
    if (
      (value as { v?: unknown } | null)?.v !== INDEX_VERSION ||
      typeof stored !== "object" ||
      stored === null
    )
      return entries;
    for (const [name, entry] of Object.entries(stored)) {
      if (!ID.test(name) || !Array.isArray(entry) || entry.length !== INDEX_ENTRY_FIELDS) continue;
      const [mtimeMs, bytes, createdAt] = entry as unknown[];
      if (
        [mtimeMs, bytes, createdAt].every(
          (n) => typeof n === "number" && Number.isFinite(n) && n >= 0,
        )
      )
        entries.set(name, {
          mtimeMs: mtimeMs as number,
          bytes: bytes as number,
          createdAt: createdAt as number,
        });
    }
    return entries;
  }

  /** Atomic (temp file, rename); no fsync, since the index is rebuilt when it is lost. */
  async #writeIndex(entries: ReadonlyMap<string, IndexEntry>): Promise<void> {
    const path = join(this.#root, INDEX_FILE);
    const temporary = join(this.#root, `${INDEX_FILE}.${randomUUID()}.tmp`);
    const body = JSON.stringify({
      v: INDEX_VERSION,
      entries: Object.fromEntries(
        [...entries].map(([name, e]) => [name, [e.mtimeMs, e.bytes, e.createdAt]]),
      ),
    });
    try {
      await writeFile(temporary, body, { mode: PRIVATE_FILE_MODE, flag: "wx" });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      this.#o.logger?.warn(
        `could not write the evidence size index ${path} (${(error as Error).message}); sizes are recomputed on the next sweep, which is slower but correct. Check the evidence directory is writable`,
      );
    }
  }

  /** `#readMeta` on `node:fs/promises`, with the same results and errors. */
  async #readMetaAsync(id: string): Promise<EvidenceItem | undefined> {
    if (!ID.test(id)) return undefined;
    const file = join(this.#root, id, META_FILE);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw this.#unreadableMeta(id, file, error);
    }
    return this.#parseMeta(id, file, text);
  }

  #readMeta(id: string): EvidenceItem | undefined {
    if (!ID.test(id)) return undefined;
    const file = join(this.#root, id, META_FILE);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw this.#unreadableMeta(id, file, error);
    }
    return this.#parseMeta(id, file, text);
  }

  #unreadableMeta(id: string, file: string, error: unknown): Error {
    return new Error(
      `Evidence metadata ${file} is unreadable (${(error as Error).message}); remove the directory ${join(this.#root, id)} and attach the file again`,
      { cause: error },
    );
  }

  #parseMeta(id: string, file: string, text: string): EvidenceItem {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw this.#unreadableMeta(id, file, error);
    }
    if (!Value.Check(tolerant(MetaSchema), value) || (value as { id?: unknown }).id !== id)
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
async function directoryBytes(directory: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(directory)) {
    try {
      const info = await lstat(join(directory, name));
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
