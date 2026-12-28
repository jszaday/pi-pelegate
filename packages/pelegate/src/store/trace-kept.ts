// The kept windows under `kept` (docs/design-trace.md, sections 3 and 7): their names, listing them,
// and clearing them together with the live files.
//
// Only names of the exact forms are touched, and no symbolic link is followed: every entry is judged
// by lstat. Problems are returned with their cause and what to do, never thrown, and hold no path.

import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { UUID_BODY } from "../kinds/patterns.ts";
import { parseTraceFileName, readTraceManifest } from "../kinds/trace-format.ts";
import type { TraceManifest } from "../ports/trace.ts";
import type { Settings } from "../settings/schema.ts";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./fs-atomic.ts";
import { isNotFound } from "./paths.ts";
import {
  TRACE_MANIFEST_NAME,
  isTraceTemporaryName,
  ownUid,
  traceDirectories,
  traceTemporaryName,
} from "./trace-files.ts";
import { listTraceFiles, type TraceEntry } from "./trace-read.ts";
import { nodeTraceSweepFs, type TraceSweepFs } from "./trace-sweep.ts";

/** The calls of keeping, listing and clearing, so a test can interleave a writer or a sweep. */
export interface TraceKeptFs extends TraceSweepFs {
  /** Creates one directory; it must not exist yet. */
  mkdir(path: string): void;
  /** Makes a directory usable by its owner only. */
  private(path: string): void;
  /** A hard link: `to` becomes another name of the file at `from`. */
  link(from: string, to: string): void;
  /** Writes a file that must not exist yet, readable by its owner only. */
  writeNew(path: string, text: string): void;
  rename(from: string, to: string): void;
  /** At most `maxBytes + 1` bytes of a regular file; undefined when it is not one. */
  read(path: string, maxBytes: number): Buffer | undefined;
}

export const nodeTraceKeptFs: TraceKeptFs = {
  ...nodeTraceSweepFs,
  mkdir: (path) => mkdirSync(path, { mode: PRIVATE_DIR_MODE }),
  // The umask may have taken bits away.
  private: (path) => chmodSync(path, PRIVATE_DIR_MODE),
  link: (from, to) => linkSync(from, to),
  writeNew: (path, text) => {
    const fd = openSync(path, "wx", PRIVATE_FILE_MODE);
    try {
      fchmodSync(fd, PRIVATE_FILE_MODE); // the umask may have taken bits away
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
  },
  rename: (from, to) => renameSync(from, to),
  read: (path, maxBytes) => {
    // O_NONBLOCK: a pipe put in the file's place must not stall the reader.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) return undefined;
      const buffer = Buffer.alloc(Math.min(info.size, maxBytes + 1));
      let length = 0;
      while (length < buffer.length) {
        const read = readSync(fd, buffer, length, buffer.length - length, length);
        if (read === 0) break;
        length += read;
      }
      return buffer.subarray(0, length);
    } finally {
      closeSync(fd);
    }
  },
};

/** `<time of keeping in ms>-<random part>`. */
const KEPT_NAME = new RegExp(`^(?<keptMs>0|[1-9]\\d*)-${UUID_BODY}$`);

export const traceKeptName = (keptMs: number, id: string): string => `${keptMs}-${id}`;

const keptTimeOf = (name: string): number | undefined => {
  const time = KEPT_NAME.exec(name)?.groups?.keptMs;
  return time === undefined ? undefined : Number(time);
};

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "unknown error";

const isOwn = (info: TraceEntry): boolean => {
  const uid = ownUid();
  return uid === undefined || info.uid === uid;
};

/** The entry at `path`, or undefined when nothing is there. Throws for every other problem. */
function entryAt(fs: TraceKeptFs, path: string): TraceEntry | undefined {
  try {
    return fs.lstat(path);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/** The names in `dir`; none when it does not exist. Throws when it is not a directory. */
function namesIn(fs: TraceKeptFs, dir: string): string[] {
  const info = entryAt(fs, dir);
  if (!info) return [];
  if (!info.isDirectory) throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
  return fs.list(dir);
}

/** The names of the kept windows: directories with the final name form. Throws as `namesIn`. */
export function keptWindowNames(fs: TraceKeptFs, kept: string): string[] {
  return namesIn(fs, kept).filter(
    (name) => keptTimeOf(name) !== undefined && entryAt(fs, join(kept, name))?.isDirectory,
  );
}

/** Something that could not be removed. `name` is relative to the trace directory. */
export interface TraceLeft {
  name: string;
  cause: string;
}

const REMOVE_ATTEMPTS = 5; // pelegate-protocol: a keeper has one link on its way; a few listings do
/** What rmdir says of a directory with entries; some systems say EEXIST. */
const NOT_EMPTY_CODES = new Set(["ENOTEMPTY", "EEXIST"]);

const NOT_OURS = "not a regular file or directory of this user; it is not followed or removed";

/**
 * Removes one temporary or kept window: its manifest, its trace files and then the directory, which
 * stays if it holds anything else. `label` names it in the result.
 */
export function removeTraceWindow(fs: TraceKeptFs, path: string, label: string): TraceLeft[] {
  for (let attempt = 1; ; attempt++) {
    const left: TraceLeft[] = [];
    try {
      for (const name of fs.list(path)) {
        if (name !== TRACE_MANIFEST_NAME && !parseTraceFileName(name)) continue;
        try {
          const info = entryAt(fs, join(path, name));
          if (!info) continue;
          if (info.isFile && isOwn(info)) fs.unlink(join(path, name));
          else left.push({ name: `${label}/${name}`, cause: NOT_OURS });
        } catch (error) {
          if (!isNotFound(error)) left.push({ name: `${label}/${name}`, cause: codeOf(error) });
        }
      }
      fs.rmdir(path);
    } catch (error) {
      // A keeper's link that was on its way when the directory was renamed lands in it after the
      // listing: list and remove again.
      if (NOT_EMPTY_CODES.has(codeOf(error)) && attempt < REMOVE_ATTEMPTS) continue;
      if (!isNotFound(error))
        left.push({ name: label, cause: `the directory could not be removed (${codeOf(error)})` });
    }
    return left;
  }
}

export type TraceKeptProblem =
  | "missing"
  | "not-regular"
  | "unreadable"
  | "too-large"
  | "version"
  | "invalid";

export interface TraceKeptWindow {
  name: string;
  path: string;
  keptMs: number;
  /** Of the regular files in it. */
  sizeBytes: number;
  files: number;
  /** Processes that have a file in it. */
  processes: number;
  manifest?: TraceManifest;
  /** Why there is no `manifest`, and what to do. */
  problem?: { reason: TraceKeptProblem; cause: string; action: string };
}

export type TraceKeptList =
  | { ok: true; windows: TraceKeptWindow[] }
  | { ok: false; reason: "unreadable"; cause: string; action: string };

const PROBLEMS: Record<TraceKeptProblem, string> = {
  missing: "it has no manifest",
  "not-regular": "its manifest is not a regular file",
  unreadable: "its manifest cannot be read",
  "too-large": "its manifest is larger than trace.readMaxBytes",
  version: "its manifest was written in another format version",
  invalid: "its manifest is damaged",
};

const problemAction: Record<TraceKeptProblem, string> = {
  missing: "Its trace files can still be exported; delete it with `pelegate trace clear`",
  "not-regular": "Its trace files can still be exported; delete it with `pelegate trace clear`",
  unreadable: "Check the permissions of the window under the data root's trace directory",
  "too-large": "Raise trace.readMaxBytes and list again",
  version: "Read it with the pelegate version that kept it",
  invalid: "Its trace files can still be exported; delete it with `pelegate trace clear`",
};

function readManifest(
  fs: TraceKeptFs,
  path: string,
  maxBytes: number,
): { manifest: TraceManifest } | { reason: TraceKeptProblem } {
  try {
    if (!fs.lstat(path).isFile) return { reason: "not-regular" };
    const data = fs.read(path, maxBytes);
    if (!data) return { reason: "not-regular" };
    if (data.length > maxBytes) return { reason: "too-large" };
    const read = readTraceManifest(data.toString("utf8"));
    return read.ok ? { manifest: read.manifest } : { reason: read.reason };
  } catch (error) {
    return { reason: isNotFound(error) ? "missing" : "unreadable" };
  }
}

/** The kept windows, oldest first. A window that a clearing removes meanwhile may be left out. */
export function listKeptTraces(options: {
  dataRoot: string;
  settings: () => Settings;
  fs?: TraceKeptFs;
}): TraceKeptList {
  const fs = options.fs ?? nodeTraceKeptFs;
  const { readMaxBytes } = options.settings().trace;
  const { root, kept } = traceDirectories(options.dataRoot);
  const windows: TraceKeptWindow[] = [];
  let names: string[];
  try {
    const info = entryAt(fs, root);
    if (info && !info.isDirectory)
      throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
    names = keptWindowNames(fs, kept);
  } catch (error) {
    return {
      ok: false,
      reason: "unreadable",
      cause: `The kept windows cannot be listed (${codeOf(error)})`,
      action: "Make trace and trace/kept under the data root directories that only you can read",
    };
  }
  for (const name of names) {
    const path = join(kept, name);
    const window: TraceKeptWindow = {
      name,
      path,
      keptMs: keptTimeOf(name)!,
      sizeBytes: 0,
      files: 0,
      processes: 0,
    };
    const processes = new Set<string>();
    try {
      // Unused entries, such as symbolic links, count neither as a file nor towards the size.
      for (const file of listTraceFiles(path, fs).files) {
        window.files += 1;
        window.sizeBytes += file.size;
        processes.add(file.id.process);
      }
    } catch {
      // Reported through the manifest below, or gone by now.
    }
    window.processes = processes.size;
    const read = readManifest(fs, join(path, TRACE_MANIFEST_NAME), readMaxBytes);
    if ("manifest" in read) window.manifest = read.manifest;
    else
      window.problem = {
        reason: read.reason,
        cause: `This window cannot be described: ${PROBLEMS[read.reason]}`,
        action: problemAction[read.reason],
      };
    windows.push(window);
  }
  windows.sort((a, b) => a.keptMs - b.keptMs || a.name.localeCompare(b.name));
  return { ok: true, windows };
}

export interface TraceCleared {
  /** True when nothing that should have gone is left. */
  ok: boolean;
  liveFiles: number;
  keptWindows: number;
  /** Temporary directories: keepings that were running or were killed. */
  temporary: number;
  left: TraceLeft[];
  /** What to do about `left`. */
  action?: string;
}

/**
 * Removes the live files, then the temporary directories, then the kept windows, and keeps the
 * directories `trace`, `live` and `kept`. A process that still records starts a new file with its
 * next flush. A keeping that runs now fails: its directory is renamed before it is emptied.
 */
export function clearTrace(options: { dataRoot: string; fs?: TraceKeptFs }): TraceCleared {
  const fs = options.fs ?? nodeTraceKeptFs;
  const { root, live, kept } = traceDirectories(options.dataRoot);
  const result: TraceCleared = {
    ok: true,
    liveFiles: 0,
    keptWindows: 0,
    temporary: 0,
    left: [],
  };
  const { left } = result;
  const failed = (name: string, error: unknown) => void left.push({ name, cause: codeOf(error) });
  const finish = (): TraceCleared => {
    result.ok = left.length === 0;
    if (!result.ok)
      result.action = "Check what is listed under the data root's trace directory and remove it";
    return result;
  };
  try {
    const info = entryAt(fs, root);
    if (!info) return finish();
    if (!info.isDirectory) {
      left.push({ name: ".", cause: NOT_OURS });
      return finish();
    }
  } catch (error) {
    failed(".", error);
    return finish();
  }

  try {
    if (entryAt(fs, live)) {
      const { files, unused } = listTraceFiles(live, fs);
      for (const { name, reason } of unused)
        if (reason !== "name" && reason !== "vanished")
          left.push({ name: `live/${name}`, cause: reason === "unreadable" ? reason : NOT_OURS });
      for (const file of files) {
        try {
          fs.unlink(file.path);
          result.liveFiles += 1;
        } catch (error) {
          if (!isNotFound(error)) failed(`live/${file.name}`, error);
        }
      }
    }
  } catch (error) {
    failed("live", error);
  }

  /** Removes each entry of `kept` that `wanted` names; counts those that are gone completely. */
  const remove = (wanted: (name: string) => boolean, rename: boolean): number => {
    let removed = 0;
    for (const name of namesIn(fs, kept).filter(wanted)) {
      let label = `kept/${name}`;
      try {
        let path = join(kept, name);
        const info = entryAt(fs, path);
        if (!info) continue;
        if (!info.isDirectory || !isOwn(info)) {
          left.push({ name: label, cause: NOT_OURS });
          continue;
        }
        if (rename) {
          // A keeper that is putting this window together can then add nothing to it and fails.
          const to = join(kept, traceTemporaryName(randomUUID()));
          fs.rename(path, to);
          path = to;
          label = `kept/${basename(to)}`;
        }
        const remains = removeTraceWindow(fs, path, label);
        left.push(...remains);
        if (remains.length === 0) removed += 1;
      } catch (error) {
        if (!isNotFound(error)) failed(label, error);
      }
    }
    return removed;
  };
  try {
    result.temporary = remove(isTraceTemporaryName, true);
    // Listed again: a keeper may have given its window the final name meanwhile.
    result.keptWindows = remove((name) => keptTimeOf(name) !== undefined, false);
  } catch (error) {
    failed("kept", error);
  }
  return finish();
}
