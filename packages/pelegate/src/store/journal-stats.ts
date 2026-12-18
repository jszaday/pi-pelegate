// Pruning of the shadow's stats files (#270; docs/design-mailbox-journal.md section 13, slice 6).
// Each owner in shadow mode writes `journal/stats/<host>/<id>.json` and rewrites it every
// journal.registryRefreshMs; nothing else ever removed one, so they accumulated per owner run.
//
// Decisions:
// - Pruned, not one rolling file per host: owners on one host run side by side, and a shared file
//   would hold whichever wrote last, losing the counters shadow mode exists to collect.
// - Only this host's directory is ever listed; another host's files are never touched (red line 5:
//   liveness cannot be proven across hosts). Nothing follows a symlink: entries are judged by
//   lstat, so a stats directory or file that is not a real directory or regular file (a symlink,
//   a FIFO, a directory) is left alone and never opened.
// - A file is removed only when every check holds: its name is the shape a shadow writes and is
//   not this process's own; it is a regular file; both its mtime and its recorded `updatedAt` are
//   at least journal.statsRetentionMs old (a live owner rewrites it every journal.registryRefreshMs,
//   and the retention's minimum is six times the largest refresh); its content names this host,
//   the same id and a version no newer than this build's. An older version is accepted so a
//   future STATS_VERSION bump does not strand the files of older builds: every version so far
//   records `host`, `id` and `updatedAt`, and a bump that drops one of them fails the content
//   check here and keeps the file. A newer version is kept, because this build cannot know
//   what a newer build's file means. Right before the unlink the file is examined again (device,
//   inode, mtime, regular), so a rewrite in between, which renames a new inode into place, is
//   never removed. A rewrite in the last instant between that check and the unlink would lose one
//   refresh of a live owner's counters, which its next refresh writes again.
// - A failure on one file skips it and goes on; the caller logs a failure of the whole pass.
import { lstatSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isNotFound } from "../journal/fs.ts";

/** What the pruner looks at: the calls it makes, so a test can interleave a rewrite. */
export interface StatsPruneFs {
  list(dir: string): string[];
  lstat(path: string): StatsEntry;
  readFile(path: string): Uint8Array;
  unlink(path: string): void;
}

export interface StatsEntry {
  dev: number;
  ino: number;
  mtimeMs: number;
  isFile: boolean;
  isDirectory: boolean;
}

export const nodeStatsPruneFs: StatsPruneFs = {
  list: (dir) => readdirSync(dir),
  lstat: (path) => {
    const s = lstatSync(path);
    return {
      dev: s.dev,
      ino: s.ino,
      mtimeMs: s.mtimeMs,
      isFile: s.isFile(),
      isDirectory: s.isDirectory(),
    };
  },
  readFile: (path) => readFileSync(path),
  unlink: (path) => unlinkSync(path),
};

/** The name a shadow gives its stats file: `<startedAt>-<hex>.json`. Anything else is not ours. */
const STATS_NAME = /^(\d+-[0-9a-f]+)\.json$/; // pelegate-protocol: the stats file name shape the shadow writes

export interface PruneStatsOptions {
  /** `<journal>/stats/<host>`: this host's stats directory, and only it. */
  hostDir: string;
  hostId: string;
  /** This process's own stats file id, never removed. */
  ownId: string;
  /** This build's stats file version: files of this or an older version may be removed. */
  version: number;
  now: number;
  retentionMs: number;
  fs?: StatsPruneFs;
}

/** Removes this host's stats files that are provably not a live owner's; returns the names removed. */
export function pruneStatsFiles(o: PruneStatsOptions): string[] {
  const fs = o.fs ?? nodeStatsPruneFs;
  let dir: StatsEntry;
  try {
    dir = fs.lstat(o.hostDir);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  // lstat: a symlink to a directory is not a directory.
  if (!dir.isDirectory) return [];
  const removed: string[] = [];
  for (const name of fs.list(o.hostDir)) {
    try {
      if (pruneOne(fs, o, name)) removed.push(name);
    } catch {
      // Gone, unreadable or replaced meanwhile: keep it, the next pass looks again.
    }
  }
  return removed;
}

function pruneOne(fs: StatsPruneFs, o: PruneStatsOptions, name: string): boolean {
  const id = STATS_NAME.exec(name)?.[1];
  if (id === undefined || id === o.ownId) return false;
  const path = join(o.hostDir, name);
  const before = fs.lstat(path);
  if (!oldRegularFile(before, o)) return false;
  const body = JSON.parse(Buffer.from(fs.readFile(path)).toString("utf8")) as {
    version?: unknown;
    host?: unknown;
    id?: unknown;
    updatedAt?: unknown;
  } | null;
  if (!body || typeof body.version !== "number" || !(body.version <= o.version)) return false;
  if (body.host !== o.hostId || body.id !== id) return false;
  if (typeof body.updatedAt !== "number" || !olderThanRetention(body.updatedAt, o)) return false;
  // Identity re-check: the same inode, untouched since it was judged.
  const again = fs.lstat(path);
  if (!oldRegularFile(again, o)) return false;
  if (again.dev !== before.dev || again.ino !== before.ino || again.mtimeMs !== before.mtimeMs)
    return false;
  fs.unlink(path);
  return true;
}

function oldRegularFile(e: StatsEntry, o: PruneStatsOptions): boolean {
  // lstat: a symlink is never a regular file, and anything but a regular file is never opened.
  return e.isFile && olderThanRetention(e.mtimeMs, o);
}

/** A time in the future of `now` is never old (retention is positive). */
function olderThanRetention(at: number, o: PruneStatsOptions): boolean {
  return Number.isFinite(at) && o.now - at >= o.retentionMs;
}
