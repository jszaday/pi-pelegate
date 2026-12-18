import assert from "node:assert/strict";
import {
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { nodeStatsPruneFs, pruneStatsFiles, type StatsPruneFs } from "./journal-stats.ts";

const HOST = "host-a";
const DAY = 86400000;
const RETENTION = 7 * DAY;
const NOW = 1700000000000;
const OLD = NOW - RETENTION - DAY;
const FRESH = NOW - DAY;

function statsRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "pelegate-stats-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "journal", "stats");
}

/** Writes a stats file as a shadow would, with its mtime and recorded update time set. */
function writeStats(
  dir: string,
  id: string,
  o: { mtime?: number; updatedAt?: number; host?: string; version?: number; bodyId?: string } = {},
): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      version: o.version ?? 1,
      host: o.host ?? HOST,
      id: o.bodyId ?? id,
      startedAt: 0,
      updatedAt: o.updatedAt ?? OLD,
      stats: {},
    }),
  );
  const mtime = (o.mtime ?? OLD) / 1000;
  utimesSync(path, mtime, mtime);
  return path;
}

function prune(
  hostDir: string,
  over: { fs?: StatsPruneFs; ownId?: string; version?: number } = {},
): string[] {
  return pruneStatsFiles({
    hostDir,
    hostId: HOST,
    ownId: over.ownId ?? "9-ffffffff",
    version: over.version ?? 1,
    now: NOW,
    retentionMs: RETENTION,
    ...(over.fs ? { fs: over.fs } : {}),
  });
}

test("a stats file of this host whose mtime and recorded update are both past retention is removed", (t) => {
  const hostDir = join(statsRoot(t), HOST);
  const path = writeStats(hostDir, "1-0a0b0c0d");
  assert.deepEqual(prune(hostDir), ["1-0a0b0c0d.json"]);
  assert.equal(existsSync(path), false);
});

test("a fresh file is kept: a recent mtime, a recent recorded update, or either in the future", (t) => {
  const hostDir = join(statsRoot(t), HOST);
  writeStats(hostDir, "1-00000001", { mtime: FRESH });
  writeStats(hostDir, "1-00000002", { updatedAt: FRESH });
  writeStats(hostDir, "1-00000003", { mtime: NOW + DAY });
  writeStats(hostDir, "1-00000004", { updatedAt: NOW + DAY });
  writeStats(hostDir, "1-00000005", { mtime: NOW - RETENTION + 1 });
  assert.deepEqual(prune(hostDir), []);
  assert.equal(readdirSync(hostDir).length, 5);
});

test("retention is inclusive: a file exactly journal.statsRetentionMs old, by mtime and by record, is removed", (t) => {
  const hostDir = join(statsRoot(t), HOST);
  const path = writeStats(hostDir, "1-0a0b0c0d", {
    mtime: NOW - RETENTION,
    updatedAt: NOW - RETENTION,
  });
  assert.deepEqual(prune(hostDir), ["1-0a0b0c0d.json"]);
  assert.equal(existsSync(path), false);
});

test("a file of an older stats version is removed after a version bump; a newer or non-numeric version is kept", (t) => {
  const hostDir = join(statsRoot(t), HOST);
  const older = writeStats(hostDir, "1-00000001", { version: 1 });
  const current = writeStats(hostDir, "1-00000002", { version: 2 });
  const newer = writeStats(hostDir, "1-00000003", { version: 3 });
  const text = join(hostDir, "1-00000004.json");
  writeFileSync(
    text,
    JSON.stringify({ version: "1", host: HOST, id: "1-00000004", updatedAt: OLD }),
  );
  utimesSync(text, OLD / 1000, OLD / 1000);
  assert.deepEqual(prune(hostDir, { version: 2 }).sort(), ["1-00000001.json", "1-00000002.json"]);
  assert.equal(existsSync(older), false);
  assert.equal(existsSync(current), false);
  assert.ok(existsSync(newer), "a newer build's file is kept");
  assert.ok(existsSync(text), "a version that is not a number is kept");
});

test("an entry that is not a regular file is never opened, even when named and dated like a stats file", (t) => {
  const hostDir = join(statsRoot(t), HOST);
  const dirEntry = join(hostDir, "1-0a0b0c0d.json");
  mkdirSync(dirEntry, { recursive: true });
  utimesSync(dirEntry, OLD / 1000, OLD / 1000);
  // A FIFO would block a read forever; a directory stands in for any non-regular entry.
  const opened: string[] = [];
  const fs: StatsPruneFs = {
    ...nodeStatsPruneFs,
    readFile: (path) => {
      opened.push(path);
      return nodeStatsPruneFs.readFile(path);
    },
  };
  assert.deepEqual(prune(hostDir, { fs }), []);
  assert.deepEqual(opened, []);
  assert.ok(existsSync(dirEntry));
});

test("this shadow's own file is kept however old it looks", (t) => {
  const hostDir = join(statsRoot(t), HOST);
  writeStats(hostDir, "1-0a0b0c0d");
  assert.deepEqual(prune(hostDir, { ownId: "1-0a0b0c0d" }), []);
  assert.equal(readdirSync(hostDir).length, 1);
});

test("another host's files are never touched: a sibling host directory, or a file in ours that names another host", (t) => {
  const root = statsRoot(t);
  const hostDir = join(root, HOST);
  const other = writeStats(join(root, "host-b"), "1-0a0b0c0d", { host: "host-b" });
  const misplaced = writeStats(hostDir, "1-0e0e0e0e", { host: "host-b" });
  assert.deepEqual(prune(hostDir), []);
  assert.ok(existsSync(other));
  assert.ok(existsSync(misplaced));
});

test("a symlink is never followed or removed, as a stats file or as the host directory", (t) => {
  const root = statsRoot(t);
  const elsewhere = join(root, "..", "elsewhere");
  const target = writeStats(elsewhere, "1-0a0b0c0d");
  const hostDir = join(root, HOST);
  mkdirSync(hostDir, { recursive: true });
  const link = join(hostDir, "1-0a0b0c0d.json");
  symlinkSync(target, link);
  lutimesSync(link, OLD / 1000, OLD / 1000); // the link itself as old as its target
  assert.deepEqual(prune(hostDir), []);
  assert.ok(existsSync(link) && existsSync(target));

  // The host directory itself a symlink to a directory of old stats files: nothing is removed.
  const linkedHost = join(root, "host-linked");
  symlinkSync(elsewhere, linkedHost);
  assert.deepEqual(prune(linkedHost), []);
  assert.ok(existsSync(target));
});

test("anything that is not a stats file this build wrote is kept", (t) => {
  const hostDir = join(statsRoot(t), HOST);
  writeStats(hostDir, "1-0a0b0c0d", { version: 2 }); // a newer build's
  writeStats(hostDir, "1-0e0e0e0e", { bodyId: "1-0f0f0f0f" }); // content names another id
  const tmp = join(hostDir, "1-0a0a0a0a.json.123.abcd.tmp");
  writeFileSync(tmp, "{}");
  utimesSync(tmp, OLD / 1000, OLD / 1000);
  const foreign = join(hostDir, "notes.json");
  writeFileSync(foreign, "{}");
  utimesSync(foreign, OLD / 1000, OLD / 1000);
  const garbled = join(hostDir, "2-0b0b0b0b.json");
  writeFileSync(garbled, "{not json");
  utimesSync(garbled, OLD / 1000, OLD / 1000);
  mkdirSync(join(hostDir, "3-0c0c0c0c.json"));
  utimesSync(join(hostDir, "3-0c0c0c0c.json"), OLD / 1000, OLD / 1000);
  assert.deepEqual(prune(hostDir), []);
  assert.equal(readdirSync(hostDir).length, 6);
});

test("a file rewritten between its check and its removal is kept, and the pass goes on to the next", (t) => {
  const hostDir = join(statsRoot(t), HOST);
  const live = writeStats(hostDir, "1-0a0b0c0d");
  const dead = writeStats(hostDir, "2-0a0b0c0d");
  let rewrote = false;
  // The owner of the first file refreshes it (an atomic rename of a new inode) right after the pruner read it.
  const fs: StatsPruneFs = {
    ...nodeStatsPruneFs,
    readFile: (path) => {
      const bytes = nodeStatsPruneFs.readFile(path);
      if (path === live && !rewrote) {
        rewrote = true;
        const next = `${live}.next`;
        writeFileSync(next, Buffer.from(bytes));
        utimesSync(next, OLD / 1000, OLD / 1000); // even an old mtime: the inode differs
        renameSync(next, live);
      }
      return bytes;
    },
  };
  assert.deepEqual(prune(hostDir, { fs }), ["2-0a0b0c0d.json"]);
  assert.ok(rewrote);
  assert.ok(existsSync(live), "the rewritten file is kept");
  assert.equal(existsSync(dead), false);
});

test("a file that vanishes or cannot be read is skipped; a missing host directory is no error", (t) => {
  const hostDir = join(statsRoot(t), HOST);
  assert.deepEqual(prune(hostDir), []);
  const gone = writeStats(hostDir, "1-0a0b0c0d");
  const dead = writeStats(hostDir, "2-0a0b0c0d");
  const fs: StatsPruneFs = {
    ...nodeStatsPruneFs,
    lstat: (path) => {
      if (path === gone) rmSync(gone, { force: true });
      return nodeStatsPruneFs.lstat(path);
    },
  };
  assert.deepEqual(prune(hostDir, { fs }), ["2-0a0b0c0d.json"]);
  assert.equal(existsSync(dead), false);
});
