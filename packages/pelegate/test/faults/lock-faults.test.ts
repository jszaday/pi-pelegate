// Fault injection for process locks: recycled and dead holder pids, damaged owner records, clock
// and mtime skew, a stale sequence lock under append, and real multi-process contention.
//
// lock.ts verifies a holder by pid and, on Linux, boot id and start ticks. The lock never
// reads a clock, so file mtimes and the store clock are irrelevant to liveness.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { existsSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import {
  acquireProcessLock,
  claimProcessLock,
  ProcessLockOccupiedError,
} from "../../src/store/lock.ts";
import { MailboxError } from "../../src/store/mailbox.ts";
import { request, settingsWith, storeWorkspace } from "../support/store-fixtures.ts";
import { waitFor } from "../support/wait.ts";
import { race } from "./support/store-race.ts";
import {
  birthOf,
  DEAD_PID,
  otherTicks,
  startBystander,
  tempDir,
  writeLock,
} from "./support/store-lock.ts";

const isOccupied = (error: unknown) => error instanceof ProcessLockOccupiedError;
const deadBirth = { bootId: "00000000-0000-4000-8000-000000000000", startTicks: "1" };

// -- pid recycling ------------------------------------------------------------------------------

test("a lock whose pid was recycled by an unrelated live process is recovered; the same process with the recorded start time is not", async (t) => {
  if (process.platform !== "linux") return t.skip("Linux process identity");
  // Source: herdsman stale-lock recovery; pid reuse (identity = pid + boot id + start ticks).
  const bystander = await startBystander();
  t.after(() => bystander.stop());
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = birthOf(bystander.pid);

  const held = join(dir, "held");
  writeLock(held, bystander.pid, real);
  assert.throws(() => claimProcessLock(held), isOccupied, "the genuine holder keeps the lock");

  const recycled = join(dir, "recycled");
  writeLock(recycled, bystander.pid, { ...real, startTicks: otherTicks(real.startTicks) });
  const release = claimProcessLock(recycled);
  assert.equal(readdirSync(recycled).length, 1, "a fresh claim replaced the stale one");
  release();
  // Negative control: the first half. Same pid, matching start time -> occupied.
});

test("a lock from before a reboot (other boot id) whose pid is live today is recovered", async (t) => {
  if (process.platform !== "linux") return t.skip("Linux process identity");
  // Source: boot id in the lock identity; pid numbers restart after a reboot.
  const bystander = await startBystander();
  t.after(() => bystander.stop());
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = birthOf(bystander.pid);
  const path = join(dir, "lock");
  writeLock(path, bystander.pid, { ...real, bootId: "00000000-0000-4000-8000-000000000000" });
  claimProcessLock(path)();
  // Negative control: the same record with the real boot id is occupied.
  const kept = join(dir, "kept");
  writeLock(kept, bystander.pid, real);
  assert.throws(() => claimProcessLock(kept), isOccupied);
});

test("a lock left by a dead pid is recovered whether or not it recorded a start time", (t) => {
  // Source: crash of the holder; claim wrapper stale recovery.
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const withBirth = join(dir, "with");
  writeLock(withBirth, DEAD_PID, deadBirth);
  const withoutBirth = join(dir, "without");
  writeLock(withoutBirth, DEAD_PID);
  claimProcessLock(withBirth)();
  claimProcessLock(withoutBirth)();
  // Negative control: the live test process holding a real claim is not recoverable.
  const live = join(dir, "live");
  const release = claimProcessLock(live);
  assert.throws(() => claimProcessLock(live), isOccupied);
  release();
});

test("a live pid with no recorded birth keeps its lock", async (t) => {
  // Linux requires birth data to verify the owner. Other platforms check pid liveness.
  const bystander = await startBystander();
  t.after(() => bystander.stop());
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "lock");
  const id = writeLock(path, bystander.pid);
  assert.throws(
    () => claimProcessLock(path, { name: "mailbox startup claim" }),
    process.platform === "linux" ? /Unable to verify mailbox startup claim/ : isOccupied,
  );
  assert.deepEqual(readdirSync(path), [`${bystander.pid}-${id}`], "nothing was removed");
  // Negative control: once the holder is gone the same lock is recoverable.
  await bystander.stop();
  claimProcessLock(path)();
});

// -- damaged lock records ----------------------------------------------------------------------

for (const [what, body] of [
  ["a zero-length owner file", ""],
  ["an owner file cut mid-JSON", '{"pid":'],
  ["an owner file of the wrong shape", JSON.stringify({ pid: "x", id: 1 })],
] as const) {
  test(`${what} makes the lock unverifiable: claim fails closed with the evidence kept`, (t) => {
    // Source: fsync-less crash leaves an empty owner file; lock.test.ts covers malformed evidence
    // only for a nonexistent pid, not truncation.
    const dir = tempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "lock");
    const id = writeLock(path, DEAD_PID, undefined, { text: body });
    assert.throws(
      () => claimProcessLock(path, { name: "mailbox startup claim" }),
      (error: unknown) => {
        assert.ok(error instanceof Error && !isOccupied(error));
        assert.match(error.message, /Unable to verify mailbox startup claim/);
        assert.ok(error.cause, "the cause is kept for the operator");
        return true;
      },
    );
    assert.deepEqual(readdirSync(path), [`${DEAD_PID}-${id}`]);
    // Negative control: a well-formed record for the same dead pid is recovered.
    rmSync(path, { recursive: true });
    writeLock(path, DEAD_PID);
    claimProcessLock(path)();
  });
}

// A damaged claim reaches the operator naming the mailbox path and the action (delete the claim).
test("a corrupt mailbox claim error names the path and the action", (t) => {
  const ws = storeWorkspace();
  t.after(ws.cleanup);
  const box = ws.store.locate("scope-session", "worker");
  ws.store.claim(box)();
  writeLock(join(box, ".starting"), DEAD_PID, undefined, { text: "" });
  assert.throws(
    () => ws.store.claim(box),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(box) &&
      /claim directory/.test(error.message) &&
      !/claim file/.test(error.message) &&
      /remove|delete/.test(error.message),
  );
});

// -- clock and mtime skew ----------------------------------------------------------------------

test("clock skew: owner-file mtime and clock play no part in liveness, in either direction", (t) => {
  // Source: lock.ts reads no clock; a stale-by-age rule would break these.
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const year = 365 * 86_400;
  const now = Date.now() / 1000;
  for (const [name, mtime] of [
    ["ancient", now - 10 * year],
    ["future", now + 10 * year],
  ] as const) {
    const live = join(dir, `live-${name}`);
    const release = claimProcessLock(live);
    const owner = join(live, readdirSync(live)[0]!);
    utimesSync(owner, mtime, mtime);
    utimesSync(live, mtime, mtime);
    assert.throws(() => claimProcessLock(live), isOccupied, `live holder, ${name} mtime`);
    release();

    const dead = join(dir, `dead-${name}`);
    writeLock(dead, DEAD_PID);
    utimesSync(join(dead, readdirSync(dead)[0]!), mtime, mtime);
    utimesSync(dead, mtime, mtime);
    claimProcessLock(dead)(); // recovered: a future mtime does not wedge it
  }
  // Negative control: the two assertions are opposite outcomes for the same mtimes (held vs dead).
});

test("clock skew: the store clock jumping far forward never lets append break a live sequence lock", async (t) => {
  // Source: #withSequenceLock waits on performance.now() and a real timer, not the injected clock. FakeClock cannot
  // run backwards; a backwards jump only moves the retention cutoff (mailbox-faults.test.ts).
  const ws = storeWorkspace(settingsWith({ lock: { assignmentWaitMs: 50 } }));
  t.after(ws.cleanup);
  const box = ws.store.locate("scope-session", "worker");
  await ws.store.append(box, "request", request(1));
  const seqLock = join(
    ws.locksDir,
    `mailbox-seq-${createHash("sha256").update(join(box, "to-child")).digest("hex")}`,
  );
  const release = claimProcessLock(seqLock);
  for (const jump of [0, 20 * 365 * 86_400_000]) {
    ws.clock.advance(jump);
    await assert.rejects(
      () => ws.store.append(box, "request", request(2)),
      (error: unknown) =>
        error instanceof MailboxError &&
        error.code === "SEQ_LOCK_BUSY" &&
        error.message.includes("lock.assignmentWaitMs"),
    );
  }
  release();
  // Negative control: after release the same append succeeds.
  assert.equal((await ws.store.append(box, "request", request(2))).seq, 2);
});

test("a contended append lets the event loop run: a loop turn runs, releases the lock, then the append lands", async (t) => {
  // Source: #190. A synchronous wait blocked the loop, so the release could not run and the append
  // failed with SEQ_LOCK_BUSY once lock.assignmentWaitMs passed. Here that is past the test timeout.
  const ws = storeWorkspace(
    settingsWith({ lock: { assignmentWaitMs: 60_000, assignmentPollMs: 2 } }),
  );
  t.after(ws.cleanup);
  const box = ws.store.locate("scope-session", "worker");
  await ws.store.append(box, "request", request(1));
  const seqLock = join(
    ws.locksDir,
    `mailbox-seq-${createHash("sha256").update(join(box, "to-child")).digest("hex")}`,
  );
  const release = claimProcessLock(seqLock);
  let ticketsAtRelease: number | undefined;
  setImmediate(() => {
    ticketsAtRelease = existsSync(`${seqLock}.queue`) ? readdirSync(`${seqLock}.queue`).length : 0;
    release();
  });
  const stored = await ws.store.append(box, "request", request(2));
  assert.equal(ticketsAtRelease, 1, "the loop ran the release while the append was queued");
  assert.equal(stored.seq, 2);
});

test("contended appends from one process all land with distinct, gap-free sequence numbers", async (t) => {
  const ws = storeWorkspace(
    settingsWith({ lock: { assignmentWaitMs: 60_000, assignmentPollMs: 2 } }),
  );
  t.after(ws.cleanup);
  const box = ws.store.locate("scope-session", "worker");
  const seqLock = join(
    ws.locksDir,
    `mailbox-seq-${createHash("sha256").update(join(box, "to-child")).digest("hex")}`,
  );
  const release = claimProcessLock(seqLock);
  const pending = [1, 2, 3, 4].map((n) => ws.store.append(box, "request", request(n)));
  let ticketsAtRelease: number | undefined;
  setImmediate(() => {
    ticketsAtRelease = existsSync(`${seqLock}.queue`) ? readdirSync(`${seqLock}.queue`).length : 0;
    release();
  });
  const seqs = (await Promise.all(pending)).map((stored) => stored.seq).sort();
  assert.deepEqual(seqs, [1, 2, 3, 4]);
  assert.equal(ticketsAtRelease, 1, "the writers were queued on the busy lock at the release");
  assert.equal(ws.store.list(box, ["request"]).length, 4);
});

test("same-process parallel appends queue on a promise: no queue ticket, no poll sleep, call order kept (#190)", async (t) => {
  const ws = storeWorkspace();
  t.after(ws.cleanup);
  const box = ws.store.locate("scope-session", "worker");
  // A ticket is taken by creating the `.queue` directory beside the lock; a poll sleep only follows one.
  const mkdir = fs.mkdirSync;
  const queues: string[] = [];
  t.mock.method(fs, "mkdirSync", (path: fs.PathLike, ...rest: unknown[]) => {
    if (String(path).endsWith(".queue")) queues.push(String(path));
    return (mkdir as (...a: unknown[]) => unknown)(path, ...rest);
  });
  syncBuiltinESMExports();
  const requests = [1, 2, 3, 4, 5, 6].map((n) => request(n));
  const stored = await Promise.all(requests.map((r) => ws.store.append(box, "request", r)));
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.deepEqual(queues, [], "no writer took a ticket");
  assert.deepEqual(
    stored.map((s) => s.seq),
    [1, 2, 3, 4, 5, 6],
    "served in call order",
  );
  assert.deepEqual(
    ws.store.list(box, ["request"]).map((r) => r.record.id),
    requests.map((r) => r.id),
  );
  // Negative control: the same appends run one after another land the same way.
  assert.equal((await ws.store.append(box, "request", request(7))).seq, 7);
});

test("with another process holding the lock only the head of the in-process line takes a ticket", async (t) => {
  const ws = storeWorkspace(
    settingsWith({ lock: { assignmentWaitMs: 5000, assignmentPollMs: 2 } }),
  );
  t.after(ws.cleanup);
  const box = ws.store.locate("scope-session", "worker");
  const seqLock = join(
    ws.locksDir,
    `mailbox-seq-${createHash("sha256").update(join(box, "to-child")).digest("hex")}`,
  );
  const release = claimProcessLock(seqLock);
  const pending = [1, 2, 3, 4].map((n) => ws.store.append(box, "request", request(n)));
  const tickets = () => (existsSync(`${seqLock}.queue`) ? readdirSync(`${seqLock}.queue`) : []);
  await waitFor(() => tickets().length > 0, { what: "a writer of this process to take a ticket" });
  for (let turn = 0; turn < 20; turn++) await new Promise((r) => setImmediate(r));
  assert.equal(tickets().length, 1, "one ticket for four writers: the head of the line");
  release();
  const seqs = (await Promise.all(pending)).map((s) => s.seq);
  assert.deepEqual(seqs, [1, 2, 3, 4], "still served in call order");
  assert.deepEqual(tickets(), [], "the ticket and queue are gone");
});

// -- stale sequence lock under append ----------------------------------------------------------

test("a sequence lock left by a dead writer does not wedge append", async (t) => {
  const ws = storeWorkspace();
  t.after(ws.cleanup);
  const box = ws.store.locate("scope-session", "worker");
  const hash = createHash("sha256").update(join(box, "to-child")).digest("hex");
  writeLock(join(ws.locksDir, `mailbox-seq-${hash}`), DEAD_PID, deadBirth);
  assert.equal((await ws.store.append(box, "request", request(1))).seq, 1);
  assert.equal(readdirSync(ws.locksDir).filter((n) => n.startsWith("mailbox-seq-")).length, 0);
});

test("a sequence lock held by a recycled pid does not wedge append", async (t) => {
  if (process.platform !== "linux") return t.skip("Linux process identity");
  const ws = storeWorkspace();
  t.after(ws.cleanup);
  const bystander = await startBystander();
  t.after(() => bystander.stop());
  const box = ws.store.locate("scope-session", "worker");
  const lockFor = (directory: string) =>
    join(ws.locksDir, `mailbox-seq-${createHash("sha256").update(directory).digest("hex")}`);
  const dir = join(box, "to-child");
  await ws.store.append(box, "request", request(1));

  const real = birthOf(bystander.pid);
  writeLock(lockFor(dir), bystander.pid, {
    ...real,
    startTicks: otherTicks(real.startTicks),
  });
  assert.equal((await ws.store.append(box, "request", request(2))).seq, 2);
  // Negative control: a lock held by the live bystander with the true start time blocks append.
  const fast = storeWorkspace(settingsWith({ lock: { assignmentWaitMs: 20 } }));
  t.after(fast.cleanup);
  const box2 = fast.store.locate("scope-session", "other");
  writeLock(
    join(
      fast.locksDir,
      `mailbox-seq-${createHash("sha256").update(join(box2, "to-child")).digest("hex")}`,
    ),
    bystander.pid,
    real,
  );
  await assert.rejects(
    () => fast.store.append(box2, "request", request(1)),
    (error: unknown) => error instanceof MailboxError && error.code === "SEQ_LOCK_BUSY",
  );
});

// -- two contenders ----------------------------------------------------------------------------

test("four processes racing to break one stale lock: exactly one wins and the lock holds one owner", async (t) => {
  // Source: acquireProcessLock in-place stale retirement; FM-58. Losers may see either `occupied` or the
  // transient verify error the test below pins as fixed; neither may
  // win, and nothing may crash.
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "contended");
  writeLock(path, DEAD_PID, deadBirth);
  const run = await race(
    dir,
    Array.from({ length: 4 }, () => ({ mode: "lock", path })),
  );
  t.after(() => run.finish());
  const outcomes = run.results.map((r) => r.outcome);
  assert.equal(outcomes.filter((o) => o === "won").length, 1, JSON.stringify(run.results));
  for (const r of run.results.filter((x) => x.outcome !== "won"))
    assert.ok(
      r.outcome === "occupied" ||
        (r.outcome === "error" &&
          (r.detail ?? "").startsWith("Unable to verify process lock <- ENOENT")),
      JSON.stringify(r),
    );
  assert.equal(readdirSync(path).length, 1, "one owner record in the canonical lock");
  // Negative control: the winner really holds it; an in-process claim is refused.
  assert.throws(() => claimProcessLock(path), isOccupied);
  assert.ok(existsSync(path));
});

// When a second contender retires the stale claim before the first contender's observation of it
// (lock.ts, the observeLockOwner call after a failed publication), the first must get
// ProcessLockOccupiedError, not "Unable to verify process lock" (cause ENOENT): through
// FileMailboxStore.claim the latter is an io failure, not MAILBOX_CLAIM_OCCUPIED. Seen in about a
// third of four-process races.
test("a contender that loses the stale-break race is told occupied", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "lock");
  writeLock(path, DEAD_PID, deadBirth);
  const original = fs.readdirSync;
  let calls = 0;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
    // Second listing of the canonical lock = the observation; the other contender wins just before it.
    if (args[0] === path && ++calls === 2) fs.renameSync(path, `${path}.taken`);
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => claimProcessLock(path), isOccupied);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("in-process: the first contender wins and its claim is not replaced by the second", (t) => {
  // Source: acquireProcessLock returns the exact claim; the loser must not unlink the winner.
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "lock");
  writeLock(path, DEAD_PID);
  const first = acquireProcessLock(path);
  assert.throws(() => acquireProcessLock(path), isOccupied);
  assert.deepEqual(readdirSync(path), [`${first.claim.pid}-${first.claim.id}`]);
  first.release();
  // Negative control: after release a second contender wins.
  acquireProcessLock(path).release();
});
