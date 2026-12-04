// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: extracted from storage.ts (atomic write, directory fsync, bounded read, metadata filter) with the size limit as a parameter.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export const PRIVATE_FILE_MODE = 0o600; // pelegate-protocol: owner-only read/write permission bits for private files
export const PRIVATE_DIR_MODE = 0o700; // pelegate-protocol: owner-only permission bits for private directories

const INCIDENTAL_METADATA = new Set([".ds_store", "desktop.ini", "thumbs.db", ".directory"]);

/** OS file-manager droppings that never count as lock or mailbox content. */
export function isIncidentalMetadata(entry: Dirent): boolean {
  return entry.isFile() && INCIDENTAL_METADATA.has(entry.name.toLowerCase());
}

/** Write `content` to a sibling temp file, fsync it, then rename over `path`; the temp file never outlives the call. */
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
