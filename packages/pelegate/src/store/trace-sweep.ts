// The sweep of the trace files (docs/design-trace.md, section 3, Limits). It needs no proof that a
// writer is dead, because trace data is expendable, and takes no lock: a name that another sweep or a
// writer removed first is simply gone.
//
// - A live file older than `trace.maxAgeMs` is deleted.
// - Beyond `trace.totalMaxBytes` the oldest go, but never the newest file of a process: a writer
//   that stands still writes to it when it goes on.
// - A temporary directory under `kept`, left by a keeper that was killed, goes at the same age.
// - The time of a file is read again just before it is deleted.
// - Only names of the exact forms are touched, and no symbolic link is followed: every entry is
//   judged by lstat. Kept windows are never touched.

import { rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { parseTraceFileName } from "../kinds/trace-format.ts";
import type { Settings } from "../settings/schema.ts";
import {
  TRACE_MANIFEST_NAME,
  isTraceTemporaryName,
  ownUid,
  traceDirectories,
} from "./trace-files.ts";
import {
  listTraceFiles,
  nodeTraceListFs,
  type TraceEntry,
  type TraceListFs,
} from "./trace-read.ts";
import { isNotFound } from "./paths.ts";

export interface TraceSweepFs extends TraceListFs {
  unlink(path: string): void;
  /** Removes an empty directory only (rmdir). */
  rmdir(path: string): void;
}

export const nodeTraceSweepFs: TraceSweepFs = {
  ...nodeTraceListFs,
  unlink: (path) => unlinkSync(path),
  rmdir: (path) => rmdirSync(path),
};

export interface TraceSweepOptions {
  dataRoot: string;
  settings: () => Settings;
  /** Wall-clock milliseconds. */
  now: () => number;
  fs?: TraceSweepFs;
}

export interface TraceSweepReport {
  /** Live files that this sweep deleted. */
  deleted: number;
  /** Abandoned temporary directories that this sweep removed. */
  temporary: number;
  /** Entries that could not be listed or removed. */
  failed: number;
}

/** Never throws for a file-system problem: it counts it and goes on. */
export function sweepTrace(options: TraceSweepOptions): TraceSweepReport {
  const fs = options.fs ?? nodeTraceSweepFs;
  const { totalMaxBytes, maxAgeMs } = options.settings().trace;
  const olderThan = options.now() - maxAgeMs;
  const report: TraceSweepReport = { deleted: 0, temporary: 0, failed: 0 };
  const { root, live, kept } = traceDirectories(options.dataRoot);

  const lstat = (path: string): TraceEntry | undefined => {
    try {
      return fs.lstat(path);
    } catch (error) {
      if (!isNotFound(error)) report.failed += 1;
      return undefined;
    }
  };
  if (!lstat(root)?.isDirectory) return report;

  /** True when the name is gone, whoever removed it. */
  const remove = (path: string): boolean => {
    try {
      fs.unlink(path);
      report.deleted += 1;
      return true;
    } catch (error) {
      if (isNotFound(error)) return true;
      report.failed += 1;
      return false;
    }
  };

  if (lstat(live)?.isDirectory) {
    try {
      const { files } = listTraceFiles(live, fs);
      const newest = new Map<string, number>();
      for (const { id } of files)
        newest.set(id.process, Math.max(newest.get(id.process) ?? 0, id.number));
      let total = files.reduce((sum, file) => sum + file.size, 0);
      // Oldest first, so what is deleted for size is the oldest that may be deleted.
      for (const file of files) {
        const spared = newest.get(file.id.process) === file.id.number;
        const due = (mtimeMs: number) => mtimeMs < olderThan || (!spared && total > totalMaxBytes);
        if (!due(file.mtimeMs)) continue;
        // Read the time again: an idle writer may have written since the listing.
        const now = lstat(file.path);
        if (now && (!now.isFile || !due(now.mtimeMs))) continue;
        if (!now || remove(file.path)) total -= file.size;
      }
    } catch {
      report.failed += 1;
    }
  }

  if (lstat(kept)?.isDirectory) {
    const uid = ownUid();
    let names: string[] = [];
    try {
      names = fs.list(kept);
    } catch {
      report.failed += 1;
    }
    for (const name of names) {
      if (!isTraceTemporaryName(name)) continue;
      const path = join(kept, name);
      const info = lstat(path);
      if (!info?.isDirectory || info.mtimeMs >= olderThan) continue;
      if (uid !== undefined && info.uid !== uid) continue;
      try {
        for (const entry of fs.list(path)) {
          if (entry !== TRACE_MANIFEST_NAME && !parseTraceFileName(entry)) continue;
          if (lstat(join(path, entry))?.isFile) fs.unlink(join(path, entry));
        }
        fs.rmdir(path); // fails, and keeps the directory, if it holds anything else
        report.temporary += 1;
      } catch (error) {
        if (!isNotFound(error)) report.failed += 1;
      }
    }
  }
  return report;
}
