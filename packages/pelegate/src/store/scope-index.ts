// A cache of which scope each mailbox directory belongs to, kept in one file per data root so a
// session that starts, or sees a directory it has not met, does not open every other scope's
// state.json to learn it. The cache is never authoritative: whatever acts on a mailbox (delivery,
// removal, retention) still reads that mailbox's state.json. Each entry carries the label as well
// as the scope, and is used only if mailboxDirName(scope, label) is the directory's name, so an
// entry that is well-formed but wrong (a flipped character, a hand edit) is dropped instead of
// hiding a mailbox from its owner. A missing, oversized, corrupt or unknown-version file reads as
// empty and is rewritten by the next learner, and builds that predate it never read it.

import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { PRIVATE_FILE_MODE, readBoundedRegularFile } from "./fs-atomic.ts";
import { byteLength, MAILBOX_DIR_PATTERN, mailboxDirName } from "./paths.ts";

/** Format version of the index file; a file with another value is ignored, not migrated. */
export const SCOPE_INDEX_VERSION = 1; // pelegate-protocol: a build that finds another version ignores the file and rebuilds it

/** An entry of the file is the pair [position in the scopes list, label]. */
const ENTRY_LENGTH = 2; // pelegate-protocol: the file's entry shape, [scope position, label]

export interface ScopeIndexEntry {
  scopeId: string;
  label: string;
}

export interface ScopeIndexRead {
  /** Directory name to its scope and label, only for entries whose hash matches the name. */
  entries: Map<string, ScopeIndexEntry>;
  /** Every well-formed entry as the file has it, unverified: for comparing, never for deciding. */
  asStored: Map<string, ScopeIndexEntry>;
  /** Why a file that exists was ignored; undefined when it was read or is simply missing. */
  ignored?: string;
}

/**
 * Reads the index; never throws. `entries` holds the verified entries of the names in `wanted`
 * (all names when it is undefined): a session that meets one new directory verifies one entry,
 * not the whole file.
 */
export function readScopeIndex(
  path: string,
  maxBytes: number,
  wanted?: ReadonlySet<string>,
): ScopeIndexRead {
  const entries = new Map<string, ScopeIndexEntry>();
  const asStored = new Map<string, ScopeIndexEntry>();
  let text: string;
  try {
    text = readBoundedRegularFile(path, maxBytes).bytes.toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries, asStored };
    return { entries, asStored, ignored: String((error as Error).message ?? error) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { entries, asStored, ignored: `it is not valid JSON (${String(error)})` };
  }
  const file = parsed as { version?: unknown; scopes?: unknown; entries?: unknown } | null;
  if (file === null || typeof file !== "object" || file.version !== SCOPE_INDEX_VERSION)
    return { entries, asStored, ignored: `its version is not ${SCOPE_INDEX_VERSION}` };
  const { scopes, entries: raw } = file;
  if (
    !Array.isArray(scopes) ||
    raw === null ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    !scopes.every((s) => typeof s === "string" && s !== "")
  )
    return { entries, asStored, ignored: "its scopes or entries have the wrong shape" };
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!MAILBOX_DIR_PATTERN.test(name) || !Array.isArray(value) || value.length !== ENTRY_LENGTH)
      continue;
    const [position, label] = value as [unknown, unknown];
    if (
      typeof position !== "number" ||
      !Number.isInteger(position) ||
      position < 0 ||
      position >= scopes.length ||
      typeof label !== "string"
    )
      continue;
    const scopeId = scopes[position] as string;
    asStored.set(name, { scopeId, label });
    if (wanted && !wanted.has(name)) continue;
    if (mailboxDirName(scopeId, label) !== name) continue; // wrong for this directory: never used
    entries.set(name, { scopeId, label });
  }
  return { entries, asStored };
}

/**
 * Writes the index atomically (temp file and rename), without a sync. Throws on a file system error, and when the
 * result would exceed `maxBytes`, which every reader would then ignore.
 */
export function writeScopeIndex(
  path: string,
  entries: ReadonlyMap<string, ScopeIndexEntry>,
  maxBytes: number,
): void {
  const scopes = [...new Set([...entries.values()].map((e) => e.scopeId))];
  const positions = new Map(scopes.map((scope, position) => [scope, position]));
  const names: Record<string, [number, string]> = {};
  for (const [name, e] of [...entries].sort(([a], [b]) => (a < b ? -1 : 1)))
    names[name] = [positions.get(e.scopeId)!, e.label];
  const text = JSON.stringify({ version: SCOPE_INDEX_VERSION, scopes, entries: names });
  if (byteLength(text) > maxBytes)
    throw new Error(
      `the index of ${entries.size} mailboxes is ${byteLength(text)} bytes, over mailbox.scopeIndexLimitBytes (${maxBytes}), so readers would ignore it; raise mailbox.scopeIndexLimitBytes`,
    );
  // Not fsynced, unlike the records: this is a cache that readers rebuild, so a torn or empty file
  // after a crash only costs a rebuild, and a spawn must not stall every session on a disk flush.
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: PRIVATE_FILE_MODE });
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The write error is the one to report.
    }
    throw error;
  }
}

/**
 * Removes temp files that `writeFileAtomically` left beside the index (a crash between creating
 * and renaming one): regular files of its naming pattern last modified before `olderThan`.
 */
export function sweepScopeIndexTemporaries(path: string, olderThan: number): void {
  const directory = dirname(path);
  const own = new RegExp(
    `^\\.${basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.[0-9a-f-]{36}\\.tmp$`,
  );
  for (const name of readdirSync(directory)) {
    if (!own.test(name)) continue;
    const file = join(directory, name);
    try {
      const info = lstatSync(file);
      if (info.isFile() && info.mtimeMs < olderThan) unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
