// Lists and reads a directory of trace files: the live one or a kept window (docs/design-trace.md,
// sections 4 and 5). Writers and sweeps run at the same time, so a file may grow, be torn or vanish.
//
// Only regular files of this user with the exact name form are opened, and no symbolic link is
// followed. Everything else is reported by name in `unused`, never an exception.

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { parseTraceFileName, readTraceFile } from "../kinds/trace-format.ts";
import type { TraceFile, TraceFileId } from "../ports/trace.ts";
import type { Settings } from "../settings/schema.ts";
import { ownUid } from "./trace-files.ts";
import { isNotFound } from "./paths.ts";

/** What an entry is, by lstat: a symbolic link is neither a file nor a directory. */
export interface TraceEntry {
  mtimeMs: number;
  size: number;
  uid: number;
  isFile: boolean;
  isDirectory: boolean;
}

/** The calls that listing makes, so a test can interleave a writer or a sweep. */
export interface TraceListFs {
  list(dir: string): string[];
  lstat(path: string): TraceEntry;
}

export const nodeTraceListFs: TraceListFs = {
  list: (dir) => readdirSync(dir),
  lstat: (path) => {
    const s = lstatSync(path);
    return {
      mtimeMs: s.mtimeMs,
      size: s.size,
      uid: s.uid,
      isFile: s.isFile(),
      isDirectory: s.isDirectory(),
    };
  },
};

export type TraceUnusedReason =
  /** Not the name of a trace file. */
  | "name"
  /** A symbolic link, a directory, a pipe or anything else that is not a regular file. */
  | "not-regular"
  | "other-user"
  /** Listed, and gone before it could be read. */
  | "vanished"
  | "unreadable"
  /** Written in another format version. */
  | "version"
  /** No usable first line. */
  | "invalid";

export interface TraceUnused {
  name: string;
  reason: TraceUnusedReason;
}

export interface TraceListedFile {
  name: string;
  path: string;
  id: TraceFileId;
  size: number;
  mtimeMs: number;
}

export interface TraceListing {
  /** Oldest first: by last write, then process start, then number. */
  files: TraceListedFile[];
  unused: TraceUnused[];
}

const reasonOf = (error: unknown): TraceUnusedReason =>
  isNotFound(error)
    ? "vanished"
    : (error as NodeJS.ErrnoException).code === "ELOOP"
      ? "not-regular"
      : "unreadable";

/**
 * The trace files of `dir`. A directory that does not exist is empty. Throws when `dir` is not a
 * directory, such as a symbolic link to one, or cannot be listed.
 */
export function listTraceFiles(dir: string, fs: TraceListFs = nodeTraceListFs): TraceListing {
  const listing: TraceListing = { files: [], unused: [] };
  let names: string[];
  try {
    if (!fs.lstat(dir).isDirectory)
      throw new Error(
        "The trace directory is not a directory; a symbolic link is not followed, so replace it with a directory",
      );
    names = fs.list(dir);
  } catch (error) {
    if (isNotFound(error)) return listing;
    throw error;
  }
  const uid = ownUid();
  for (const name of names) {
    const id = parseTraceFileName(name);
    if (!id) {
      listing.unused.push({ name, reason: "name" });
      continue;
    }
    const path = join(dir, name);
    try {
      const info = fs.lstat(path);
      if (!info.isFile) listing.unused.push({ name, reason: "not-regular" });
      else if (uid !== undefined && info.uid !== uid)
        listing.unused.push({ name, reason: "other-user" });
      else listing.files.push({ name, path, id, size: info.size, mtimeMs: info.mtimeMs });
    } catch (error) {
      listing.unused.push({ name, reason: reasonOf(error) });
    }
  }
  listing.files.sort(
    (a, b) => a.mtimeMs - b.mtimeMs || a.id.startMs - b.id.startMs || a.id.number - b.id.number,
  );
  return listing;
}

export type TraceFileContent =
  | {
      ok: true;
      file: TraceFile;
      /** The file is longer than `trace.readMaxBytes`; what follows was not read. */
      truncated: boolean;
    }
  | { ok: false; reason: TraceUnusedReason };

/** Reads at most `maxBytes` of one listed file. */
export function readListedTraceFile(path: string, maxBytes: number): TraceFileContent {
  let fd: number | undefined;
  try {
    // O_NONBLOCK: a pipe put in the file's place must not stall the reader.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile()) return { ok: false, reason: "not-regular" };
    const uid = ownUid();
    if (uid !== undefined && info.uid !== uid) return { ok: false, reason: "other-user" };
    // One byte more than allowed shows that something was cut. The file may grow after fstat; what
    // was there then is enough.
    const buffer = Buffer.alloc(Math.min(info.size, maxBytes + 1));
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, length);
      if (read === 0) break;
      length += read;
    }
    const read = readTraceFile(buffer.toString("utf8", 0, Math.min(length, maxBytes)));
    return read.ok ? { ok: true, file: read.file, truncated: length > maxBytes } : read;
  } catch (error) {
    return { ok: false, reason: reasonOf(error) };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export interface TraceReadFile extends TraceListedFile {
  file: TraceFile;
  truncated: boolean;
}

export interface TraceDirectoryRead {
  files: TraceReadFile[];
  unused: TraceUnused[];
}

/** Lists `dir` and reads each of its trace files. Throws as `listTraceFiles` does. */
export function readTraceDirectory(options: {
  dir: string;
  settings: () => Settings;
}): TraceDirectoryRead {
  const { readMaxBytes } = options.settings().trace;
  const { files, unused } = listTraceFiles(options.dir);
  const result: TraceDirectoryRead = { files: [], unused };
  for (const listed of files) {
    const content = readListedTraceFile(listed.path, readMaxBytes);
    if (content.ok)
      result.files.push({ ...listed, file: content.file, truncated: content.truncated });
    else unused.push({ name: listed.name, reason: content.reason });
  }
  return result;
}
