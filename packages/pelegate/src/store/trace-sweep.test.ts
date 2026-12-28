import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { traceFileName } from "../kinds/trace-format.ts";
import { DEFAULTS } from "../settings/schema.ts";
import {
  TRACE_MANIFEST_NAME,
  ensureTraceDirectories,
  traceDirectories,
  traceTemporaryName,
} from "./trace-files.ts";
import { nodeTraceSweepFs, sweepTrace, type TraceSweepFs } from "./trace-sweep.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const A = "44444444-4444-4444-8444-444444444444";
const B = "55555555-5555-4555-8555-555555555555";
const nameOf = (process: string, number: number) =>
  traceFileName({ startMs: 5, pid: 6, process, number })!;

function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "trace-sweep-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataRoot = join(dir, "data");
  ensureTraceDirectories(dataRoot);
  const directories = traceDirectories(dataRoot);
  const put = (path: string, ageHours: number, bytes = 100) => {
    writeFileSync(path, "x".repeat(bytes));
    age(path, ageHours);
    return path;
  };
  const age = (path: string, ageHours: number) => {
    const seconds = (NOW - ageHours * HOUR) / 1000;
    utimesSync(path, seconds, seconds);
  };
  const putLive = (process: string, number: number, ageHours: number) =>
    put(join(directories.live, nameOf(process, number)), ageHours);
  const sweep = (totalMaxBytes = 1_000_000, fs?: TraceSweepFs) =>
    sweepTrace({
      dataRoot,
      now: () => NOW,
      fs,
      settings: () => ({
        ...DEFAULTS,
        trace: { ...DEFAULTS.trace, totalMaxBytes, maxAgeMs: 24 * HOUR },
      }),
    });
  const left = () => readdirSync(directories.live).sort();
  return { dir, dataRoot, ...directories, put, age, putLive, sweep, left };
}

test("files older than trace.maxAgeMs go, newest of a process or not", (t) => {
  const w = world(t);
  w.putLive(A, 1, 25);
  w.putLive(B, 1, 23);
  assert.deepEqual(w.sweep(), { deleted: 1, temporary: 0, failed: 0 });
  assert.deepEqual(w.left(), [nameOf(B, 1)]);
});

test("beyond trace.totalMaxBytes the oldest go, but not the newest file of a process", (t) => {
  const w = world(t);
  // B stands still: its only file is the oldest of all, and it writes to it when it goes on.
  w.putLive(B, 1, 20);
  w.putLive(A, 1, 10);
  w.putLive(A, 2, 9);
  w.putLive(A, 3, 1);
  // A link under a later number is not B's newest file.
  symlinkSync(join(w.dir, "nothing"), join(w.live, nameOf(B, 2)));
  w.sweep(300);
  rmSync(join(w.live, nameOf(B, 2)));
  assert.deepEqual(w.left(), [nameOf(A, 2), nameOf(A, 3), nameOf(B, 1)]);
  w.sweep(0);
  assert.deepEqual(w.left(), [nameOf(A, 3), nameOf(B, 1)]);
});

test("a file that was written since the listing is kept", (t) => {
  const w = world(t);
  // The newest of its process and too old by the listing: its idle writer writes just afterwards.
  const path = w.putLive(A, 1, 25);
  let listed = false;
  const report = w.sweep(0, {
    ...nodeTraceSweepFs,
    lstat: (at) => {
      const entry = nodeTraceSweepFs.lstat(at);
      if (at === path && !listed) {
        listed = true;
        w.age(path, 0);
      }
      return entry;
    },
  });
  assert.equal(report.deleted, 0);
  assert.deepEqual(w.left(), [nameOf(A, 1)]);
});

test("only trace file names are touched, and no symbolic link is followed", (t) => {
  const w = world(t);
  const outside = join(w.dir, "outside");
  mkdirSync(outside);
  const victim = w.put(join(outside, nameOf(A, 1)), 100);
  w.put(join(w.live, "notes.txt"), 100);
  // Two, so that the older one is not spared as the newest of its process.
  symlinkSync(victim, join(w.live, nameOf(B, 1)));
  symlinkSync(victim, join(w.live, nameOf(B, 2)));
  symlinkSync(outside, join(w.kept, traceTemporaryName(A)));
  w.age(outside, 100);
  w.sweep(0);
  assert.ok(existsSync(victim));
  assert.deepEqual(w.left(), [nameOf(B, 1), nameOf(B, 2), "notes.txt"].sort());
  assert.deepEqual(readdirSync(w.kept), [traceTemporaryName(A)]);
  const nested = join(outside, "live");
  mkdirSync(nested);
  const other = w.put(join(nested, nameOf(A, 1)), 100);
  // The live directory, then the whole trace directory, is a link to files that are not ours to touch.
  for (const linked of [w.live, w.root]) {
    rmSync(linked, { recursive: true });
    symlinkSync(outside, linked);
    assert.deepEqual(w.sweep(0), { deleted: 0, temporary: 0, failed: 0 }, linked);
    assert.ok(existsSync(victim), linked);
    assert.ok(existsSync(other), linked);
  }
});

test("abandoned temporary directories under kept go at the same age; kept windows stay", (t) => {
  const w = world(t);
  const make = (name: string, ageHours: number, extra?: string) => {
    const path = join(w.kept, name);
    mkdirSync(path);
    w.put(join(path, nameOf(A, 1)), 100);
    w.put(join(path, TRACE_MANIFEST_NAME), 100);
    if (extra) w.put(join(path, extra), 100);
    w.age(path, ageHours);
    return path;
  };
  const old = make(traceTemporaryName(A), 25);
  const young = make(traceTemporaryName(B), 1);
  const window = make("a-kept-window", 100);
  const strange = make(traceTemporaryName("66666666-6666-4666-8666-666666666666"), 25, "mine");
  // A link under a trace file name is not a file of the window.
  const linked = make(traceTemporaryName("77777777-7777-4777-8777-777777777777"), 25);
  symlinkSync(join(window, nameOf(A, 1)), join(linked, nameOf(B, 1)));
  w.age(linked, 25);
  const report = w.sweep(0);
  assert.equal(report.temporary, 1);
  assert.equal(report.failed, 2);
  assert.deepEqual(readdirSync(linked), [nameOf(B, 1)]);
  assert.equal(existsSync(old), false);
  for (const path of [young, window]) assert.equal(readdirSync(path).length, 2, path);
  assert.deepEqual(readdirSync(strange), ["mine"]);
});

test("two sweeps at once: what the other one removed is not a failure", (t) => {
  const w = world(t);
  for (const n of [1, 2, 3]) w.putLive(A, n, 30);
  const temporary = join(w.kept, traceTemporaryName(A));
  mkdirSync(temporary);
  w.age(temporary, 30);
  let other: ReturnType<typeof w.sweep> | undefined;
  const report = w.sweep(0, {
    ...nodeTraceSweepFs,
    unlink: (path) => {
      other ??= w.sweep(0);
      nodeTraceSweepFs.unlink(path);
    },
  });
  assert.equal(other?.deleted, 3);
  assert.equal(report.failed, 0);
  assert.deepEqual(w.left(), []);
});

test("a file or directory that vanishes between the listing and its lstat is not a failure", (t) => {
  const w = world(t);
  w.putLive(A, 1, 30);
  const report = w.sweep(0, {
    ...nodeTraceSweepFs,
    list: (dir) => [
      ...nodeTraceSweepFs.list(dir),
      ...(dir === w.live ? [nameOf(B, 1)] : [traceTemporaryName(B)]),
    ],
  });
  assert.deepEqual(report, { deleted: 1, temporary: 0, failed: 0 });
});
