// Append under the sequence lock (#187): the record is written and fsynced under a temp name before the
// lock, and only the counter, the rename into place and the directory sync run under it. These tests
// pin the order of those steps and the on-disk state when a step fails, because #193's incremental
// peer listing assumes a record with a lower number never becomes visible after a higher one.
//
// Negative control for each test is named in its last comment line.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { existsSync, readdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { MailboxError } from "../../src/store/mailbox.ts";
import { claimProcessLock } from "../../src/store/lock.ts";
import { request, settingsWith, storeWorkspace } from "../support/store-fixtures.ts";

type Trace = string[];

/**
 * Traces fsyncs and renames. While `lockPath` exists the sequence lock is held by this process (its
 * critical section is synchronous), so the events recorded then are the ones inside the lock; the
 * lock's own claim syncs its owner record before the canonical directory appears, so they count
 * as outside. `inside` and `outside` are fsync counts; `events` lists the inside events in order.
 */
function traceFsyncs(t: test.TestContext, lockPath: string, directory: string) {
  const trace = { inside: 0, outside: 0, events: [] as Trace, snapshots: [] as string[][] };
  const fsync = fs.fsyncSync;
  const rename = fs.renameSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (existsSync(lockPath)) {
      trace.inside += 1;
      trace.events.push("fsync");
      trace.snapshots.push(readdirSync(directory));
    } else trace.outside += 1;
    fsync(fd);
  });
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (existsSync(lockPath) && dirname(to) === directory)
      trace.events.push(`rename:${basename(to) === ".seq" ? ".seq" : "record"}`);
    rename(from, to);
  });
  syncBuiltinESMExports();
  return trace;
}

const lockFor = (locksDir: string, directory: string) =>
  join(locksDir, `mailbox-seq-${createHash("sha256").update(directory).digest("hex")}`);

const stray = (directory: string) => readdirSync(directory).filter((n) => n.endsWith(".tmp"));

test("append syncs three times under the lock, in the order counter, rename, directory; the record content sync is outside", async (t) => {
  const ws = storeWorkspace();
  t.after(ws.cleanup);
  const box = ws.store.locate("scope-session", "worker");
  const directory = join(box, "to-child");
  await ws.store.append(box, "request", request(1)); // creates the directory
  const trace = traceFsyncs(t, lockFor(ws.locksDir, directory), directory);
  const stored = await ws.store.append(box, "request", request(2));
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(stored.seq, 2);
  assert.deepEqual(
    trace.events,
    ["fsync", "rename:.seq", "fsync", "rename:record", "fsync"],
    "counter content, counter rename, counter directory, record rename, record directory",
  );
  assert.equal(trace.inside, 3);
  assert.equal(trace.outside, 2, "the record content (staged) and the lock's own owner record");
  // Negative control: markProcessed has no staged write, so all of its fsyncs but the lock's are inside.
  const marks = traceFsyncs(t, lockFor(ws.locksDir, box), box);
  await ws.store.markProcessed(box, "child", request(1).id);
  assert.equal(marks.inside, 2, "file content and directory");
});

test("the record is not visible while the counter is written, and the counter is durable before the record is", async (t) => {
  const ws = storeWorkspace();
  t.after(ws.cleanup);
  const box = ws.store.locate("scope-session", "worker");
  const directory = join(box, "to-child");
  await ws.store.append(box, "request", request(1));
  const rename = fs.renameSync;
  let counterAtRecordRename: string | undefined;
  let listedBeforeRename: number[] = [];
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (dirname(to) === directory && basename(to) !== ".seq") {
      counterAtRecordRename = readFileSync(join(directory, ".seq"), "utf8");
      listedBeforeRename = ws.store.list(box, ["request"]).map((r) => r.seq);
      assert.ok(
        stray(directory).length >= 1,
        "the staged temp exists while the counter is written",
      );
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  await ws.store.append(box, "request", request(2));
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(counterAtRecordRename, "2", "the counter already holds the new number");
  assert.deepEqual(
    listedBeforeRename,
    [1],
    "readers see only the earlier record, never a partial one",
  );
  assert.deepEqual(stray(directory), [], "no temp is left behind");
  // Negative control: after the append both records are listed in order.
  assert.deepEqual(
    ws.store.list(box, ["request"]).map((r) => r.seq),
    [1, 2],
  );
});

test("a failure renaming the record skips the number, never reuses it, and leaves no temp or half record", async (t) => {
  const ws = storeWorkspace();
  t.after(ws.cleanup);
  const box = ws.store.locate("scope-session", "worker");
  const directory = join(box, "to-child");
  await ws.store.append(box, "request", request(1));
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (dirname(to) === directory && basename(to) !== ".seq")
      throw new Error("injected rename failure");
    rename(from, to);
  });
  syncBuiltinESMExports();
  await assert.rejects(
    () => ws.store.append(box, "request", request(2)),
    /injected rename failure/,
  );
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.deepEqual(stray(directory), [], "the staged temp was removed");
  assert.deepEqual(
    ws.store.list(box, ["request"]).map((r) => r.seq),
    [1],
  );
  assert.equal(
    readFileSync(join(directory, ".seq"), "utf8"),
    "2",
    "the counter was already advanced",
  );
  // Negative control: the next append takes 3, so 2 is skipped and no number is reused.
  assert.equal((await ws.store.append(box, "request", request(3))).seq, 3);
});

test("a failure syncing the directory after the rename leaves the whole record, and a retry of the same id returns it", async (t) => {
  const ws = storeWorkspace();
  t.after(ws.cleanup);
  const box = ws.store.locate("scope-session", "worker");
  const directory = join(box, "to-child");
  await ws.store.append(box, "request", request(1));
  const fsync = fs.fsyncSync;
  let inside = 0;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (existsSync(lockFor(ws.locksDir, directory)) && ++inside === 3)
      throw new Error("injected sync failure");
    fsync(fd);
  });
  syncBuiltinESMExports();
  await assert.rejects(() => ws.store.append(box, "request", request(2)), /injected sync failure/);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.deepEqual(stray(directory), []);
  assert.deepEqual(
    ws.store.list(box, ["request"]).map((r) => [r.seq, r.record.id]),
    [
      [1, request(1).id],
      [2, request(2).id],
    ],
    "visible and complete, in order",
  );
  // Negative control: the retry does not write a second copy.
  assert.equal((await ws.store.append(box, "request", request(2))).seq, 2);
  assert.equal(ws.store.list(box, ["request"]).length, 2);
});

test("a duplicate id and a busy lock both remove the staged temp", async (t) => {
  const ws = storeWorkspace(settingsWith({ lock: { assignmentWaitMs: 30 } }));
  t.after(ws.cleanup);
  const box = ws.store.locate("scope-session", "worker");
  const directory = join(box, "to-child");
  await ws.store.append(box, "request", request(1));
  await ws.store.append(box, "request", request(1)); // duplicate id: returns the stored record
  assert.deepEqual(stray(directory), [], "duplicate");
  const release = claimProcessLock(lockFor(ws.locksDir, directory));
  try {
    await assert.rejects(
      () => ws.store.append(box, "request", request(2)),
      (error: unknown) => error instanceof MailboxError && error.code === "SEQ_LOCK_BUSY",
    );
    assert.deepEqual(stray(directory), [], "busy lock");
  } finally {
    release();
  }
  // Negative control: a stray temp from a crashed writer is invisible to readers and does not block append.
  fs.writeFileSync(join(directory, ".request-x.json.deadbeef.tmp"), "{");
  assert.equal((await ws.store.append(box, "request", request(2))).seq, 2);
  assert.equal(ws.store.list(box, ["request"]).length, 2);
});
