// The file-system port of the journal: exactly the calls the writer and reader make, so a test can
// wrap them to inject a short write or to interleave a writer step between two reader steps.
import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";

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
