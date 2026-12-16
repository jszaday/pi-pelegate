// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: extracted from storage.ts (atomic write, directory fsync, bounded read, metadata filter) with the size limit as a parameter.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export const PRIVATE_FILE_MODE = 0o600; // pelegate-protocol: owner-only read/write permission bits for private files
export const PRIVATE_DIR_MODE = 0o700; // pelegate-protocol: owner-only permission bits for private directories

const INCIDENTAL_METADATA = new Set([".ds_store", "desktop.ini", "thumbs.db", ".directory"]);

/** OS file-manager droppings that never count as lock or mailbox content. */
export function isIncidentalMetadata(entry: Dirent): boolean {
  return entry.isFile() && INCIDENTAL_METADATA.has(entry.name.toLowerCase());
}

/**
 * Write `content` to a sibling temp file, fsync it, rename over `path`, then fsync the directory so the rename
 * survives a crash. The temp file never outlives the call; a directory sync failure after the rename leaves the
 * complete file in place and throws, so a retry rewrites it.
 */
export function writeFileAtomically(path: string, content: string, mode = PRIVATE_FILE_MODE): void {
  const directory = dirname(path);
  const temporaryPath = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  let descriptor: number | undefined;
  let cleanupError: unknown;
  let cleanupFailed = false;
  try {
    descriptor = openSync(temporaryPath, "wx", PRIVATE_FILE_MODE);
    writeFileSync(descriptor, content, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    chmodSync(temporaryPath, mode);
    renameSync(temporaryPath, path);
    fsyncDirectory(directory);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    try {
      unlinkSync(temporaryPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        cleanupFailed = true;
        cleanupError = error;
      }
    }
  }
  if (cleanupFailed) throw cleanupError;
}

/**
 * The first half of `writeFileAtomically`: write `content` to a new temp file `.<name>.<uuid>.tmp` in
 * `directory`, fsync it and return its path, leaving the rename (and the directory sync that makes it
 * durable) to the caller. The caller owns the file: it renames it into place or unlinks it. Splitting
 * the two lets the content fsync run outside a lock that only the rename needs to be under.
 */
export function stageFileDurably(
  directory: string,
  name: string,
  content: string,
  mode = PRIVATE_FILE_MODE,
): string {
  const temporaryPath = join(directory, `.${name}.${randomUUID()}.tmp`);
  const descriptor = openSync(temporaryPath, "wx", PRIVATE_FILE_MODE);
  try {
    writeFileSync(descriptor, content, "utf8");
    fsyncSync(descriptor);
  } catch (error) {
    closeSync(descriptor);
    unlinkSync(temporaryPath);
    throw error;
  }
  closeSync(descriptor);
  try {
    chmodSync(temporaryPath, mode);
  } catch (error) {
    unlinkSync(temporaryPath);
    throw error;
  }
  return temporaryPath;
}

/** Make a rename inside `directory` durable. A no-op on Windows, where directories cannot be opened for fsync. */
export function fsyncDirectory(directory: string): void {
  if (process.platform === "win32") return;
  const dirFd = openSync(directory, "r");
  try {
    fsyncSync(dirFd);
  } finally {
    try {
      closeSync(dirFd);
    } catch {
      // Cleanup must not replace the persistence outcome.
    }
  }
}

/** Directories whose creation was synced successfully by this process, so steady-state writes skip the sync. */
const durableDirectories = new Set<string>();

/**
 * Create `directory` and persist the entries of every directory that may have been created: each ancestor
 * from the directory's parent up to `anchor` (default: the parent of the topmost directory this call created).
 * Pass the anchor for a store's own root so a chain left unsynced by an earlier crash is healed too. A failed
 * sync throws without recording the directory, so a retry syncs again even though the directories now exist.
 * Returns whether this call created `directory`.
 */
export function makeDirectoryDurable(
  directory: string,
  anchor?: string,
  mode = PRIVATE_DIR_MODE,
): boolean {
  const created = mkdirSync(directory, { recursive: true, mode });
  if (created === undefined && durableDirectories.has(directory)) return false;
  const stop = anchor ?? dirname(created ?? directory);
  for (let current = dirname(directory); ; current = dirname(current)) {
    fsyncDirectory(current);
    if (current === stop || dirname(current) === current) break;
  }
  durableDirectories.add(directory);
  return created !== undefined;
}

/**
 * Read one regular file of at most `maxBytes`, refusing symlinks and files that change identity
 * between the check and the read. Returns the bytes and their sha256 hex digest.
 */
export function readBoundedRegularFile(
  path: string,
  maxBytes: number,
): { bytes: Buffer; sha256: string } {
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maxBytes)
    throw new Error(
      `File "${path}" is missing, not a regular file, or larger than ${maxBytes} bytes; replace it with a regular file within the limit or raise the size setting`,
    );
  const fd = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino)
      throw new Error(`File "${path}" changed while it was being read; retry the read`);
    const bytes = readFileSync(fd);
    if (bytes.length > maxBytes)
      throw new Error(
        `File "${path}" grew beyond ${maxBytes} bytes while it was being read; raise the size setting or shrink the file`,
      );
    return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    closeSync(fd);
  }
}

/**
 * The real path of `path`, which may not exist yet: the nearest existing ancestor is resolved
 * and the missing tail re-appended. Stores call this once on their roots so every later key
 * and containment check compares real paths, never a symlinked spelling of the same directory.
 */
export function realpathAllowingMissing(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(absolute);
    if (parent === absolute) throw error;
    return join(realpathAllowingMissing(parent), basename(absolute));
  }
}

/** Names `writeFileAtomically` gives its temp files: `.<name>.<uuid>.tmp`. */
const TEMPORARY_FILE = /^\..+\.tmp$/;

/**
 * Delete leftover `.<name>.<uuid>.tmp` regular files in `directory` last modified before
 * `olderThan` (epoch ms), the debris of a crash between temp creation and rename. A temp file
 * newer than the cutoff may be mid-write and is never touched; symlinks are never followed, and
 * a `directory` that is itself a symlink or not a directory is skipped (no names removed).
 * Returns the names removed.
 * TODO(#48): the directory check runs once, then each name is unlinked by path, so a directory
 * swapped to a symlink in between could redirect an unlink; accepted while directories are private.
 */
export function sweepStaleTemporaryFiles(directory: string, olderThan: number): string[] {
  let names: string[];
  try {
    if (!lstatSync(directory).isDirectory()) return [];
    names = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!TEMPORARY_FILE.test(name)) continue;
    const path = join(directory, name);
    try {
      const info = lstatSync(path);
      if (!info.isFile() || info.mtimeMs >= olderThan) continue;
      unlinkSync(path);
      removed.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return removed;
}

/**
 * `sweepStaleTemporaryFiles` on `node:fs/promises`: every call returns to the event loop, so a long
 * sweep never holds the main thread. Same rules: only regular `.<name>.<uuid>.tmp` files last modified
 * before `olderThan`, nothing through a symlink (lstat, never stat), and a `directory` that is a
 * link or not a directory is skipped. A directory swapped to a link between the check and an unlink
 * is the accepted race of #48, no wider than in the synchronous version. `signal` ends the sweep early.
 */
export async function sweepStaleTemporaryFilesAsync(
  directory: string,
  olderThan: number,
  signal?: AbortSignal,
): Promise<string[]> {
  let names: string[];
  try {
    if (!(await lstat(directory)).isDirectory()) return [];
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!TEMPORARY_FILE.test(name)) continue;
    signal?.throwIfAborted();
    const path = join(directory, name);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.mtimeMs >= olderThan) continue;
      await unlink(path);
      removed.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return removed;
}
