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
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createHash } from "node:crypto";
import {
  fsyncDirectory,
  isIncidentalMetadata,
  readBoundedRegularFile,
  realpathAllowingMissing,
  sweepStaleTemporaryFiles,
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

test("sweepStaleTemporaryFiles removes only old regular temp files", () => {
  const old = new Date(1000);
  const stale = join(dir, ".a.json.1111.tmp");
  const fresh = join(dir, ".a.json.2222.tmp");
  const notTemp = join(dir, "a.json");
  const link = join(dir, ".a.json.3333.tmp.link.tmp");
  for (const file of [stale, fresh, notTemp]) writeFileSync(file, "x");
  utimesSync(stale, old, old);
  utimesSync(notTemp, old, old);
  symlinkSync(notTemp, link);
  assert.deepEqual(sweepStaleTemporaryFiles(dir, 2000), [".a.json.1111.tmp"]);
  assert.deepEqual(readdirSync(dir).sort(), [basename(fresh), basename(link), "a.json"].sort());
  assert.deepEqual(sweepStaleTemporaryFiles(join(dir, "missing"), 2000), []);
});

test("sweepStaleTemporaryFiles skips a directory argument that is a symlink, and sweeps a real one", () => {
  const outside = mkdtempSync(join(tmpdir(), "pelegate-outside-"));
  try {
    const victim = join(outside, ".x.tmp");
    writeFileSync(victim, "x");
    utimesSync(victim, new Date(1000), new Date(1000));
    const linked = join(dir, "linked");
    symlinkSync(outside, linked);
    assert.deepEqual(sweepStaleTemporaryFiles(linked, 2000), []);
    assert.deepEqual(readdirSync(outside), [".x.tmp"], "a file outside the directory is kept");
    const real = join(dir, "real");
    mkdirSync(real);
    const stale = join(real, ".x.tmp");
    writeFileSync(stale, "x");
    utimesSync(stale, new Date(1000), new Date(1000));
    assert.deepEqual(
      sweepStaleTemporaryFiles(real, 2000),
      [".x.tmp"],
      "control: a real directory is swept",
    );
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});
