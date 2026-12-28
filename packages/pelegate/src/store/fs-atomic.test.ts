import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { createHash } from "node:crypto";
import {
  fsyncDirectory,
  isIncidentalMetadata,
  makeDirectoryDurable,
  readBoundedRegularFile,
  realpathAllowingMissing,
  sweepStaleTemporaryFilesAsync,
  writeFileAtomically,
} from "./fs-atomic.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pelegate-fsatomic-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("writeFileAtomically writes content with private mode and leaves no temp file", () => {
  const path = join(dir, "a.json");
  writeFileAtomically(path, "one");
  writeFileAtomically(path, "two");
  assert.equal(readFileSync(path, "utf8"), "two");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ["a.json"]);
});

test("writeFileAtomically honors an explicit mode", () => {
  const path = join(dir, "b");
  writeFileAtomically(path, "x", 0o640);
  assert.equal(statSync(path).mode & 0o777, 0o640);
});

test("writeFileAtomically failure leaves the target intact and removes the temp file", () => {
  const path = join(dir, "c");
  writeFileAtomically(path, "keep");
  mkdirSync(join(dir, "d"));
  assert.throws(() => writeFileAtomically(join(dir, "d"), "x"), {
    code: /EISDIR|ENOTEMPTY|EEXIST|EPERM/,
  });
  assert.equal(readFileSync(path, "utf8"), "keep");
  assert.deepEqual(readdirSync(dir).sort(), ["c", "d"]);
});

test("writeFileAtomically into a missing directory reports the OS error", () => {
  assert.throws(() => writeFileAtomically(join(dir, "missing", "f"), "x"), {
    code: "ENOENT",
  });
});

test("fsyncDirectory succeeds on a directory and fails on a missing one", () => {
  fsyncDirectory(dir);
  assert.throws(() => fsyncDirectory(join(dir, "nope")), { code: "ENOENT" });
});

test("readBoundedRegularFile returns bytes and digest", () => {
  const path = join(dir, "r");
  writeFileSync(path, "hello");
  const result = readBoundedRegularFile(path, 5);
  assert.equal(result.bytes.toString("utf8"), "hello");
  assert.equal(result.sha256, createHash("sha256").update("hello").digest("hex"));
});

test("readBoundedRegularFile rejects oversize files, naming cause and action", () => {
  const path = join(dir, "big");
  writeFileSync(path, "123456");
  assert.throws(
    () => readBoundedRegularFile(path, 5),
    /larger than 5 bytes.*raise the size setting/,
  );
});

test("readBoundedRegularFile rejects symlinks and directories", () => {
  const target = join(dir, "t");
  writeFileSync(target, "x");
  symlinkSync(target, join(dir, "link"));
  assert.throws(() => readBoundedRegularFile(join(dir, "link"), 10), /not a regular file/);
  assert.throws(() => readBoundedRegularFile(dir, 10), /not a regular file/);
});

test("isIncidentalMetadata matches known names case-insensitively and only files", () => {
  writeFileSync(join(dir, ".DS_Store"), "");
  writeFileSync(join(dir, "real"), "");
  mkdirSync(join(dir, "Thumbs.db"));
  const byName = Object.fromEntries(
    readdirSync(dir, { withFileTypes: true }).map((e) => [e.name, isIncidentalMetadata(e)]),
  );
  assert.deepEqual(byName, {
    ".DS_Store": true,
    real: false,
    "Thumbs.db": false,
  });
});

test("realpathAllowingMissing resolves a symlinked ancestor and keeps the missing tail", () => {
  const real = join(dir, "real");
  mkdirSync(real);
  symlinkSync(real, join(dir, "link"));
  const expected = join(realpathSync(real), "a", "b");
  assert.equal(realpathAllowingMissing(join(dir, "link", "a", "b")), expected);
  assert.notEqual(join(dir, "link", "a", "b"), expected, "control: the spellings differ");
});

test("sweepStaleTemporaryFilesAsync removes only old regular temp files", async () => {
  const old = new Date(1000);
  const stale = join(dir, ".a.json.1111.tmp");
  const fresh = join(dir, ".a.json.2222.tmp");
  const notTemp = join(dir, "a.json");
  const link = join(dir, ".a.json.3333.tmp.link.tmp");
  for (const file of [stale, fresh, notTemp]) writeFileSync(file, "x");
  utimesSync(stale, old, old);
  utimesSync(notTemp, old, old);
  symlinkSync(notTemp, link);
  assert.deepEqual(await sweepStaleTemporaryFilesAsync(dir, 2000), [".a.json.1111.tmp"]);
  assert.deepEqual(readdirSync(dir).sort(), [basename(fresh), basename(link), "a.json"].sort());
  assert.deepEqual(await sweepStaleTemporaryFilesAsync(join(dir, "missing"), 2000), []);
});

test("sweepStaleTemporaryFilesAsync skips a symlinked directory and stops on abort", async () => {
  const outside = mkdtempSync(join(tmpdir(), "pelegate-outside-"));
  try {
    const victim = join(outside, ".x.tmp");
    writeFileSync(victim, "x");
    utimesSync(victim, new Date(1000), new Date(1000));
    const linked = join(dir, "linked");
    symlinkSync(outside, linked);
    assert.deepEqual(await sweepStaleTemporaryFilesAsync(linked, 2000), []);
    assert.deepEqual(readdirSync(outside), [".x.tmp"], "a file outside the directory is kept");
    const real = join(dir, "real");
    mkdirSync(real);
    const stale = join(real, ".x.tmp");
    writeFileSync(stale, "x");
    utimesSync(stale, new Date(1000), new Date(1000));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(sweepStaleTemporaryFilesAsync(real, 2000, controller.signal), {
      name: "AbortError",
    });
    assert.deepEqual(
      await sweepStaleTemporaryFilesAsync(real, 2000),
      [".x.tmp"],
      "control: it sweeps",
    );
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

/** Records every fsync by the path its descriptor was opened with; `fail` names a path whose fsync throws. */
function recordFsyncs(t: import("node:test").TestContext, fail?: () => string | undefined) {
  const fdPaths = new Map<number, string>();
  const events: string[] = [];
  const originalOpen = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = originalOpen(...args);
    fdPaths.set(fd, String(args[0]));
    return fd;
  });
  const originalFsync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    const target = fdPaths.get(fd) ?? "";
    events.push(target);
    if (target === fail?.()) throw new Error(`fsync failed for ${target}`);
    originalFsync(fd);
  });
  const originalRename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    events.push("rename");
    originalRename(from, to);
  });
  syncBuiltinESMExports();
  return events;
}
const restore = (t: import("node:test").TestContext) => {
  t.mock.restoreAll();
  syncBuiltinESMExports();
};
const posix = process.platform !== "win32";

test("writeFileAtomically fsyncs the file, renames, then fsyncs the directory", (t) => {
  const events = recordFsyncs(t);
  try {
    writeFileAtomically(join(dir, "d.json"), "x");
  } finally {
    restore(t);
  }
  assert.deepEqual(
    events.map((event) => (event.endsWith(".tmp") ? "fsync-file" : event)),
    posix ? ["fsync-file", "rename", dir] : ["fsync-file", "rename"],
  );
});

test("a directory fsync failure after the rename leaves a complete file and a retry succeeds", (t) => {
  if (!posix) return t.skip("directories are not synced on Windows");
  const path = join(dir, "e.json");
  recordFsyncs(t, () => dir);
  try {
    assert.throws(() => writeFileAtomically(path, "kept"), /fsync failed/);
    assert.equal(readFileSync(path, "utf8"), "kept");
    assert.deepEqual(readdirSync(dir), ["e.json"]);
  } finally {
    restore(t);
  }
  writeFileAtomically(path, "kept");
  assert.equal(readFileSync(path, "utf8"), "kept");
});

test("makeDirectoryDurable syncs every ancestor up to the anchor, then only the first time", (t) => {
  if (!posix) return t.skip("directories are not synced on Windows");
  const leaf = join(dir, "a", "b");
  const events = recordFsyncs(t);
  try {
    makeDirectoryDurable(leaf, dir);
    // Created: a (entry in dir) and b (entry in a); synced as their containing directories.
    assert.deepEqual([...events].sort(), [dir, join(dir, "a")].sort());
    events.length = 0;
    makeDirectoryDurable(leaf, dir);
    assert.deepEqual(events, [], "an already durable directory is not synced again");
  } finally {
    restore(t);
  }
});

test("makeDirectoryDurable reports whether it created the directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-created-"));
  try {
    const leaf = join(dir, "a", "b");
    assert.equal(makeDirectoryDurable(leaf, dir), true);
    assert.equal(makeDirectoryDurable(leaf, dir), false, "already there");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("makeDirectoryDurable retries the sync after a failure even though the directories exist", (t) => {
  if (!posix) return t.skip("directories are not synced on Windows");
  const leaf = join(dir, "x", "y");
  let failing: string | undefined = join(dir, "x");
  const events = recordFsyncs(t, () => failing);
  try {
    assert.throws(() => makeDirectoryDurable(leaf, dir), /fsync failed/);
    failing = undefined;
    events.length = 0;
    makeDirectoryDurable(leaf, dir);
    assert.ok(events.includes(join(dir, "x")), "the failed directory is synced on retry");
  } finally {
    restore(t);
  }
});

test("makeDirectoryDurable heals an existing directory chain left unsynced by an earlier process", (t) => {
  if (!posix) return t.skip("directories are not synced on Windows");
  const leaf = join(dir, "p", "q");
  mkdirSync(leaf, { recursive: true });
  const events = recordFsyncs(t);
  try {
    makeDirectoryDurable(leaf, dir);
    assert.ok(events.includes(dir) && events.includes(join(dir, "p")), events.join(","));
  } finally {
    restore(t);
  }
});

/** Replaces `path` by an atomic rename just before each of its first `times` opens. */
function replaceBeforeOpen(t: TestContext, path: string, times: number): { opens: number } {
  const seen = { opens: 0 };
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === path && ++seen.opens <= times) writeFileAtomically(path, `v${seen.opens}`);
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return seen;
}

test("readBoundedRegularFile opens an undisturbed file once", (t) => {
  const path = join(dir, "r");
  writeFileSync(path, "v0");
  const seen = replaceBeforeOpen(t, path, 0);
  assert.equal(readBoundedRegularFile(path, 5).bytes.toString("utf8"), "v0");
  assert.equal(seen.opens, 1);
});

test("readBoundedRegularFile reads the replacement of a file replaced during the read", (t) => {
  const path = join(dir, "r");
  writeFileSync(path, "v0");
  const seen = replaceBeforeOpen(t, path, 1);
  const read = readBoundedRegularFile(path, 5);
  assert.equal(read.bytes.toString("utf8"), "v1");
  assert.equal(read.sha256, createHash("sha256").update("v1").digest("hex"));
  assert.equal(seen.opens, 2);
});

test("readBoundedRegularFile gives up on a file that is replaced at every attempt", (t) => {
  const path = join(dir, "r");
  writeFileSync(path, "v0");
  const seen = replaceBeforeOpen(t, path, Infinity);
  assert.throws(
    () => readBoundedRegularFile(path, 5),
    /changed while it was being read; retry the read/,
  );
  assert.equal(seen.opens, 3);
});
