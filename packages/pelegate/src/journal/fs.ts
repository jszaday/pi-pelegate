// The file-system port of the journal: exactly the calls the writer and reader make, so a test can
// wrap them to inject a short write or to interleave a writer step between two reader steps.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

const TEMP_SUFFIX_BYTES = 4; // pelegate-protocol: random bytes in an atomic-write temporary name, beside the pid

export interface JournalFs {
  /** Creates the directory and its parents. */
  mkdir(path: string): void;
  /** Opens for appending (O_APPEND), creating the file. */
  openAppend(path: string): number;
  /** Opens read-only; throws ENOENT when absent. */
  openRead(path: string): number;
  /** One write call; returns the bytes written, which may be fewer than given. */
  write(fd: number, data: Uint8Array): number;
  fsync(fd: number): void;
  close(fd: number): void;
  /** Size in bytes of the file behind the descriptor. */
  size(fd: number): number;
  /** One read call at `position`; returns the bytes read (0 at the end). */
  read(fd: number, into: Uint8Array, position: number): number;
  /** Entry names of a directory; throws ENOENT when absent. */
  list(dir: string): string[];
  /** Size of the file at `path` without opening it; throws ENOENT when absent. */
  statSize(path: string): number;
  /** Creates (or truncates) a file with these bytes and fsyncs it. */
  createFile(path: string, data: Uint8Array): void;
  /** Exclusive hard link: throws EEXIST when `to` exists. */
  link(from: string, to: string): void;
  unlink(path: string): void;
  /** The whole file; throws ENOENT when absent. */
  readFile(path: string): Uint8Array;
  /**
   * Replaces the file with these bytes so a reader sees the old or the new content, never a mix:
   * a temporary sibling named with this pid and a random suffix, fsync, rename, then an fsync of
   * the directory so the rename survives a crash.
   */
  writeFileAtomic(path: string, data: Uint8Array): void;
  /** Removes the directory and everything beneath it (a symlink is unlinked, not followed). */
  removeDir(path: string): void;
  /** fsyncs the directory itself, so a create, rename or unlink inside it is durable. */
  fsyncDir(path: string): void;
  /** The canonical path; throws ENOENT when absent. */
  realpath(path: string): string;
  /** Device and inode of the file behind the descriptor, as one comparable string. */
  fileId(fd: number): string;
  /** Device and inode of the file at `path` (following a symlink, as `open` does); throws ENOENT when absent. */
  pathId(path: string): string;
}

function fsyncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export const nodeJournalFs: JournalFs = {
  mkdir: (path) => void mkdirSync(path, { recursive: true }),
  openAppend: (path) => openSync(path, "a"),
  openRead: (path) => openSync(path, "r"),
  write: (fd, data) => writeSync(fd, data),
  fsync: (fd) => fsyncSync(fd),
  close: (fd) => closeSync(fd),
  size: (fd) => fstatSync(fd).size,
  read: (fd, into, position) => readSync(fd, into, 0, into.length, position),
  list: (dir) => readdirSync(dir),
  statSize: (path) => statSync(path).size,
  createFile: (path, data) => {
    const fd = openSync(path, "w");
    try {
      writeSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
  link: (from, to) => linkSync(from, to),
  unlink: (path) => unlinkSync(path),
  readFile: (path) => readFileSync(path),
  // A crash between creating the temporary and the rename leaves `<name>.<pid>.<hex>.tmp`; the retention sweep removes it by age and pid (store/journal-sweep.ts, #256).
  writeFileAtomic: (path, data) => {
    const temporary = `${path}.${process.pid}.${randomBytes(TEMP_SUFFIX_BYTES).toString("hex")}.tmp`;
    try {
      const fd = openSync(temporary, "wx");
      try {
        writeSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {}
      throw error;
    }
    fsyncDirectory(dirname(path));
  },
  removeDir: (path) => rmSync(path, { recursive: true }),
  fsyncDir: fsyncDirectory,
  realpath: (path) => realpathSync(path),
  fileId: (fd) => {
    const s = fstatSync(fd);
    return `${s.dev}:${s.ino}`;
  },
  pathId: (path) => {
    const s = statSync(path);
    return `${s.dev}:${s.ino}`;
  },
};

/** A Node file-system error: its code is a POSIX name such as EMFILE, not an ERR_* internal code. */
export function isFileSystemError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9]+$/.test(code);
}

export function isNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ESTALE";
}
