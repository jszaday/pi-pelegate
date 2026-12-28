// Fair (arrival-ordered) claims: a live earlier ticket holds a claimant back, a proven-dead or expired one does not.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { after, test, type TestContext } from "node:test";
import {
  claimProcessLock,
  claimProcessLockFair,
  type LockTime,
  ProcessLockOccupiedError,
  tryClaimProcessLockFair,
} from "./lock.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { waitFor } from "../../test/support/wait.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const WAIT = { waitMs: 300, pollMs: 5, headPollMs: 1 };
// The age of a ticket a claimant outwaits: it expires before the claimant gives up.
const AHEAD_MS = 100;
// Fake wall-clock origin, far from the real time, so a ticket age read from the real clock shows.
const EPOCH_MS = 1_000_000_000_000;
// A claim that sleeps this often under fake time is not going to end.
const MAX_SLEEPS = 10_000;
// Wait bounds for claims that a test drives by hand.
const STEPPED = { waitMs: 5000, pollMs: 2, headPollMs: 1 };
const OPTIONS = { name: "test lock", occupiedMessage: "busy" };

function lockPath(): string {
  const root = mkdtempSync(join(tmpdir(), "pelegate-fair-lock-"));
  roots.push(root);
  return join(root, "lock");
}

function liveBirth(pid: number, startTicks?: string) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat
    .slice(stat.lastIndexOf(") ") + 2)
    .trim()
    .split(/\s+/);
  return {
    bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    startTicks: startTicks ?? fields[19]!,
  };
}

/** Fake time in which a sleep passes at once: for expiry and deadlines. */
function autoTime() {
  let elapsed = 0;
  const sleeps: number[] = [];
  const time: LockTime = {
    wallMs: () => EPOCH_MS + elapsed,
    monoMs: () => elapsed,
    sleep: async (ms) => {
      sleeps.push(ms);
      if (sleeps.length > MAX_SLEEPS)
        throw new Error(`fake time: ${MAX_SLEEPS} sleeps without an end; the claim is stuck`);
      elapsed += ms;
    },
  };
  return { time, sleeps, elapsed: () => elapsed };
}

/** Fake time that moves only when the test advances `clock`: for acting between polls. */
function steppedTime() {
  const clock = new FakeClock();
  const time: LockTime = {
    wallMs: () => EPOCH_MS + clock.now(),
    monoMs: () => clock.now(),
    sleep: (ms) => clock.sleep(ms),
  };
  return { time, clock };
}

/**
 * A stepped claim after its last advance. Fake time stands still here, so a claim that has not ended by
 * now never would: the wait says so instead of the run ending with the promise still pending.
 */
async function ended<T>(claim: Promise<T>): Promise<T> {
  let done = false;
  const mark = () => (done = true);
  claim.then(mark, mark);
  await waitFor(() => done, { what: "the stepped claim to take the lock after the last advance" });
  return claim;
}

/** Plants a ticket in `path`'s queue as another claimant would have written it. */
function plantTicket(
  path: string,
  pid: number,
  options: {
    now: number;
    ageMs?: number;
    content?: string;
    birth?: { bootId: string; startTicks: string };
  },
): string {
  const queue = `${path}.queue`;
  mkdirSync(queue, { recursive: true });
  const id = randomUUID();
  const time = String(options.now - (options.ageMs ?? 0)).padStart(15, "0");
  const name = `${time}-${pid}-${id}`;
  writeFileSync(
    join(queue, name),
    options.content ??
      JSON.stringify({
        pid,
        id,
        ...(options.birth || process.platform === "linux"
          ? { linuxBirth: options.birth ?? liveBirth(pid) }
          : {}),
      }),
  );
  return name;
}

/** Measured from the ticket's own time, as its expiry is. */
function ticketAge(name: string, time: LockTime): number {
  return time.wallMs() - Number(name.split("-")[0]);
}

/** Names of the tickets still queued for `path`; none when the queue directory is gone. */
function ticketsLeft(path: string): string[] {
  return existsSync(`${path}.queue`) ? readdirSync(`${path}.queue`) : [];
}

/** Claim and release at once. */
async function claimAndRelease(path: string, time: LockTime): Promise<void> {
  (await claimProcessLockFair(path, OPTIONS, WAIT, time))();
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(child.pid);
  return child.pid;
}

test("an uncontended claim takes the lock at once and leaves no ticket", async () => {
  const path = lockPath();
  const fake = autoTime();
  const release = await claimProcessLockFair(path, OPTIONS, WAIT, fake.time);
  assert.deepEqual(fake.sleeps, [], "never slept");
  assert.throws(() => claimProcessLock(path, OPTIONS), ProcessLockOccupiedError);
  release();
  assert.ok(!existsSync(`${path}.queue`), "no ticket or queue was created");
});

test("a free lock is not taken past a live earlier ticket until that ticket expires", async () => {
  const path = lockPath();
  const fake = autoTime();
  const name = plantTicket(path, process.pid, { now: fake.time.wallMs(), ageMs: AHEAD_MS });
  await claimAndRelease(path, fake.time);
  assert.ok(ticketAge(name, fake.time) > WAIT.waitMs, "claimed past a live earlier ticket");
  // Claimed on the first poll at which the ticket is older than the bound.
  assert.equal(fake.elapsed(), WAIT.waitMs - AHEAD_MS + WAIT.pollMs);
  assert.deepEqual(ticketsLeft(path), [], "the expired ticket and the queue directory are removed");
});

test("negative control: the same claim succeeds once no ticket is ahead", async () => {
  const path = lockPath();
  const fake = autoTime();
  await claimAndRelease(path, fake.time);
  assert.deepEqual(fake.sleeps, [], "never slept");
});

test("a ticket whose owner process is dead is skipped and retired", async () => {
  const path = lockPath();
  const fake = autoTime();
  const name = plantTicket(path, deadPid(), {
    now: fake.time.wallMs(),
    ageMs: 1,
    birth: { bootId: randomUUID(), startTicks: "1" },
  });
  await claimAndRelease(path, fake.time);
  assert.deepEqual(fake.sleeps, [], "dead ticket skipped without waiting");
  assert.ok(!ticketsLeft(path).includes(name), "dead ticket removed");
  assert.ok(!existsSync(`${path}.queue`), "the empty queue directory is removed");
});

test(
  "a ticket whose PID now belongs to a younger process is dead by start time",
  { skip: process.platform !== "linux" },
  async () => {
    const path = lockPath();
    const fake = autoTime();
    const name = plantTicket(path, process.pid, {
      now: fake.time.wallMs(),
      ageMs: 1,
      birth: liveBirth(process.pid, "1"),
    });
    await claimAndRelease(path, fake.time);
    assert.deepEqual(fake.sleeps, [], "skipped without waiting");
    assert.ok(!ticketsLeft(path).includes(name));
  },
);

test("a ticket that cannot be verified holds claimants back like a live one until it expires", async () => {
  const path = lockPath();
  const fake = autoTime();
  const name = plantTicket(path, process.pid, {
    now: fake.time.wallMs(),
    ageMs: AHEAD_MS,
    content: "{not json",
  });
  await claimAndRelease(path, fake.time);
  assert.ok(ticketAge(name, fake.time) > WAIT.waitMs, "claimed past an unverifiable ticket");
  assert.equal(fake.elapsed(), WAIT.waitMs - AHEAD_MS + WAIT.pollMs);
  assert.ok(
    !ticketsLeft(path).includes(name),
    "an unverifiable ticket is removed once it is past the wait bound",
  );
});

for (const [what, content] of [
  ["empty", ""],
  ["cut short", '{"pid":'],
] as const)
  test(`a dead process's ${what} ticket is skipped and retired by the PID in its name (#393)`, async () => {
    const path = lockPath();
    const { time } = autoTime();
    const name = plantTicket(path, deadPid(), { now: time.wallMs(), ageMs: 1, content });
    const release = tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs, time);
    assert.ok(release, "the dead ticket does not hold a non-waiting claimant back");
    release();
    assert.ok(!ticketsLeft(path).includes(name), "dead ticket removed");
    assert.ok(!existsSync(`${path}.queue`), "the empty queue directory is removed");
  });

test("negative control: a live process's empty ticket (created, not yet written) keeps its place (#393)", () => {
  const path = lockPath();
  const { time } = autoTime();
  const name = plantTicket(path, process.pid, { now: time.wallMs(), ageMs: 1, content: "" });
  assert.equal(tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs, time), undefined);
  assert.deepEqual(ticketsLeft(path), [name], "the live ticket is left alone");
});

test("an empty ticket whose PID cannot be signalled (EPERM) counts: the process exists (#393)", (t) => {
  const path = lockPath();
  const { time } = autoTime();
  const pid = deadPid();
  const name = plantTicket(path, pid, { now: time.wallMs(), ageMs: 1, content: "" });
  const kill = process.kill.bind(process);
  let probed = 0;
  t.mock.method(process, "kill", (target: number, signal?: NodeJS.Signals | number) => {
    if (target !== pid) return kill(target, signal);
    probed++;
    throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
  });
  assert.equal(tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs, time), undefined);
  assert.ok(probed > 0, "the PID in the name was probed");
  assert.deepEqual(ticketsLeft(path), [name], "the ticket is left alone");
});

test("a ticket older than the wait bound no longer holds claimants back", async () => {
  const path = lockPath();
  const fake = autoTime();
  const name = plantTicket(path, process.pid, {
    now: fake.time.wallMs(),
    ageMs: WAIT.waitMs + 1,
    content: "{not json",
  });
  await claimAndRelease(path, fake.time);
  assert.deepEqual(fake.sleeps, [], "never slept");
  assert.ok(!ticketsLeft(path).includes(name), "an expired ticket is removed");
});

test("a busy lock times out with the occupied error and takes its own ticket back", async () => {
  const path = lockPath();
  const fake = autoTime();
  const release = claimProcessLock(path, OPTIONS);
  try {
    await assert.rejects(() => claimProcessLockFair(path, OPTIONS, WAIT, fake.time), /busy/);
    assert.equal(fake.elapsed(), WAIT.waitMs, "gave up exactly at the wait bound");
    assert.deepEqual(ticketsLeft(path), []);
  } finally {
    release();
  }
});

test("a contended claim waits on a timer: the event loop keeps running until the lock is released", async () => {
  // On the default real time: this is about the real sleep yielding to the event loop.
  const path = lockPath();
  const held = claimProcessLock(path, OPTIONS);
  let released = false;
  setImmediate(() => {
    released = true;
    held();
  });
  // A synchronous wait would block that callback and throw "busy" after the bound; this claim
  // resolves only once the loop has run it. Its own bound is past the test timeout, so that a slow
  // machine cannot reach it.
  // pelegate-real-time: the default sleep is the subject, so the release is an event and not a timer.
  const release = await claimProcessLockFair(path, OPTIONS, { ...STEPPED, waitMs: 60_000 });
  assert.equal(released, true, "the claim resolved before the loop ran the release");
  release();
});

test("a waiter whose own ticket vanishes joins the queue again instead of waiting without a place (#192)", async () => {
  const path = lockPath();
  const held = claimProcessLock(path, OPTIONS);
  const { time, clock } = steppedTime();
  const ahead = plantTicket(path, process.pid, { now: time.wallMs(), ageMs: 1 });
  let release: (() => void) | undefined;
  const claim = claimProcessLockFair(path, OPTIONS, STEPPED, time).then((r) => (release = r));
  const own = () => ticketsLeft(path).filter((name) => name !== ahead);
  assert.equal(own().length, 1, "the waiter took a ticket");
  const first = own()[0]!;
  // Another claimant expired the ticket (a wall-clock step) or it was removed by hand.
  unlinkSync(join(`${path}.queue`, first));
  await clock.advanceAsync(STEPPED.pollMs);
  assert.equal(own().length, 1, "the waiter took a new ticket");
  assert.notEqual(own()[0], first);
  // Ordering still holds: it is behind the live ticket ahead of it, so it does not take the lock.
  held();
  await clock.advanceAsync(STEPPED.pollMs);
  assert.equal(release, undefined, "the lock was taken past the ticket ahead");
  unlinkSync(join(`${path}.queue`, ahead));
  await clock.advanceAsync(STEPPED.pollMs);
  (await ended(claim))();
  assert.deepEqual(
    ticketsLeft(path),
    [],
    "the waiter's ticket and the queue directory are removed",
  );
});

test("negative control: a waiter whose ticket is intact keeps the same ticket while it waits", async () => {
  const path = lockPath();
  const held = claimProcessLock(path, OPTIONS);
  const { time, clock } = steppedTime();
  const claim = claimProcessLockFair(path, OPTIONS, STEPPED, time);
  const [first] = ticketsLeft(path);
  assert.ok(first, "the waiter took a ticket");
  await clock.advanceAsync(30); // many poll rounds
  assert.deepEqual(ticketsLeft(path), [first], "the ticket was kept, not replaced");
  held();
  await clock.advanceAsync(STEPPED.pollMs);
  (await ended(claim))();
});

test("tryClaimProcessLockFair takes a free lock without a ticket and releases it", () => {
  const path = lockPath();
  const release = tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs);
  assert.ok(release, "a free lock is claimed");
  assert.throws(() => claimProcessLock(path, OPTIONS), ProcessLockOccupiedError);
  release();
  assert.ok(!existsSync(`${path}.queue`), "no ticket or queue was created");
  claimProcessLock(path, OPTIONS)(); // released: retakeable
});

test("tryClaimProcessLockFair does not wait: a busy lock gives undefined at once and leaves it untouched", (t) => {
  const path = lockPath();
  const held = claimProcessLock(path, OPTIONS);
  // A synchronous wait shows as a blocking Atomics.wait or, since each claim publishes by one rename
  // to the lock's path, as a second rename, whatever the machine's speed.
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === path) attempts++;
    rename(from, to);
  });
  syncBuiltinESMExports();
  const blocked = t.mock.method(Atomics, "wait", () => "timed-out" as const);
  try {
    assert.equal(tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs), undefined);
    assert.equal(blocked.mock.callCount(), 0, "never blocked");
    assert.equal(attempts, 1, "tried once, not waited for");
    assert.deepEqual(ticketsLeft(path), [], "no ticket was taken");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    held();
  }
});

test("tryClaimProcessLockFair stands back for a live queued ticket, but not for a dead or expired one", () => {
  const path = lockPath();
  const { time } = autoTime();
  const now = time.wallMs();
  const live = plantTicket(path, process.pid, { now, ageMs: 1 });
  assert.equal(
    tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs, time),
    undefined,
    "live ticket ahead",
  );
  assert.deepEqual(ticketsLeft(path), [live], "the live ticket is left alone");
  unlinkSync(join(`${path}.queue`, live));
  plantTicket(path, deadPid(), {
    now,
    ageMs: 1,
    birth: { bootId: randomUUID(), startTicks: "1" },
  });
  plantTicket(path, process.pid, {
    now,
    ageMs: WAIT.waitMs + 1,
    content: "{not json",
  });
  const release = tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs, time);
  assert.ok(release, "dead and expired tickets do not count");
  release();
  assert.deepEqual(ticketsLeft(path), [], "they are retired");
});

test("a queue directory that vanishes while it is being created is created again, not thrown as ENOENT", async (t) => {
  // A recursive mkdir that finds the directory existing stats it, and ENOENT follows if the head's
  // rmdir lands in between. Inject that ENOENT from the mkdir of the queue.
  const path = lockPath();
  const held = claimProcessLock(path, OPTIONS);
  const mkdir = fs.mkdirSync;
  let injected = 0;
  t.mock.method(fs, "mkdirSync", (dir: fs.PathLike, ...rest: unknown[]) => {
    if (String(dir) === `${path}.queue` && injected++ < 2)
      throw Object.assign(new Error("ENOENT: injected"), { code: "ENOENT" });
    return (mkdir as (...a: unknown[]) => unknown)(dir, ...rest);
  });
  syncBuiltinESMExports();
  const { time, clock } = steppedTime();
  const claim = claimProcessLockFair(path, { ...OPTIONS }, STEPPED, time);
  assert.equal(ticketsLeft(path).length, 1, "the waiter took a ticket");
  held();
  await clock.advanceAsync(STEPPED.pollMs);
  (await ended(claim))();
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.ok(injected >= 2, "the injected failures were hit and retried");
  // Negative control: more failures than JOIN_RETRIES still surface the error (no endless loop).
  const other = lockPath();
  const heldOther = claimProcessLock(other, OPTIONS);
  t.mock.method(fs, "mkdirSync", (dir: fs.PathLike, ...rest: unknown[]) => {
    if (String(dir) === `${other}.queue`)
      throw Object.assign(new Error("ENOENT: persistent"), { code: "ENOENT" });
    return (mkdir as (...a: unknown[]) => unknown)(dir, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      claimProcessLockFair(other, OPTIONS, STEPPED, autoTime().time),
      /ENOENT: persistent/,
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    heldOther();
  }
});

test("a ticket write that macOS fails with EINVAL (directory being removed) is retried, not thrown", async (t) => {
  const path = lockPath();
  let held: (() => void) | undefined = claimProcessLock(path, OPTIONS);
  const write = fs.writeFileSync;
  let injected = 0;
  t.mock.method(fs, "writeFileSync", (file: fs.PathLike, ...rest: unknown[]) => {
    if (String(file).startsWith(`${path}.queue/`) && injected++ < 2)
      throw Object.assign(new Error("EINVAL: injected"), { code: "EINVAL" });
    return (write as (...a: unknown[]) => unknown)(file, ...rest);
  });
  syncBuiltinESMExports();
  try {
    const { time, clock } = steppedTime();
    const claim = claimProcessLockFair(path, OPTIONS, STEPPED, time);
    assert.equal(ticketsLeft(path).length, 1, "the waiter took a ticket");
    held();
    held = undefined;
    await clock.advanceAsync(STEPPED.pollMs);
    (await ended(claim))();
    assert.ok(injected >= 2, "the injected failures were hit and retried");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    held?.(); // the lock is still held only if the test failed before releasing it
  }
});

/** Makes the next `failures` ticket writes in `path`'s queue create the file, then fail with `code`. */
function failTicketWrites(t: TestContext, path: string, code: string, failures: number) {
  const write = fs.writeFileSync;
  const injected = { count: 0 };
  t.mock.method(fs, "writeFileSync", (file: fs.PathLike, data: string, options: object) => {
    if (!String(file).startsWith(`${path}.queue/`) || injected.count >= failures)
      return write(file, data, options);
    write(file, "", options);
    injected.count++;
    throw Object.assign(new Error(`${code}: injected`), { code });
  });
  syncBuiltinESMExports();
  return injected;
}

test("a ticket write that fails after creating the file leaves no ticket behind (#393)", async (t) => {
  const path = lockPath();
  const { time } = autoTime();
  const ahead = plantTicket(path, process.pid, { now: time.wallMs(), ageMs: 1 }); // queued already
  const injected = failTicketWrites(t, path, "ENOSPC", 1);
  try {
    await assert.rejects(claimProcessLockFair(path, OPTIONS, WAIT, time), /ENOSPC: injected/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(injected.count, 1, "the injected failure was hit");
  assert.deepEqual(ticketsLeft(path), [ahead], "only the waiter's own ticket is queued");
  unlinkSync(join(`${path}.queue`, ahead));
  const release = tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs, time);
  assert.ok(release, "the next claim does not wait for a leftover ticket");
  release();
});

test("a retried ticket write does not meet the file its failed attempt created (#393)", async (t) => {
  const path = lockPath();
  let held: (() => void) | undefined = claimProcessLock(path, OPTIONS);
  const injected = failTicketWrites(t, path, "EINVAL", 2);
  try {
    const { time, clock } = steppedTime();
    const claim = claimProcessLockFair(path, OPTIONS, STEPPED, time);
    // A rejected claim (EEXIST) fails the test at the await below.
    held();
    held = undefined;
    await clock.advanceAsync(STEPPED.pollMs);
    (await ended(claim))();
    assert.equal(injected.count, 2, "both injected failures were hit");
    assert.deepEqual(ticketsLeft(path), []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    held?.();
  }
});
