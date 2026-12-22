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
import { setTimeout as delay } from "node:timers/promises";
import { after, test, type TestContext } from "node:test";
import {
  claimProcessLock,
  claimProcessLockFair,
  ProcessLockOccupiedError,
  tryClaimProcessLockFair,
} from "./lock.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const WAIT = { waitMs: 300, pollMs: 5, headPollMs: 1 };
// The age of a ticket a claimant outwaits. The ticket expires after the same bound as the claim
// gives up, so one planted just before the claim expires within a millisecond of that.
const AHEAD_MS = 100;
const FAST_MS = 100; // a claim that skips a ticket returns well inside the wait bound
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

/** Plants a ticket in `path`'s queue as another claimant would have written it. */
function plantTicket(
  path: string,
  pid: number,
  options: {
    ageMs?: number;
    content?: string;
    birth?: { bootId: string; startTicks: string };
  } = {},
): string {
  const queue = `${path}.queue`;
  mkdirSync(queue, { recursive: true });
  const id = randomUUID();
  const time = String(Date.now() - (options.ageMs ?? 0)).padStart(15, "0");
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

/** Measured from the ticket's own time, as its expiry is, so a stall in the test cannot shorten it. */
function ticketAge(name: string): number {
  return Date.now() - Number(name.split("-")[0]);
}

/** Names of the tickets still queued for `path`; none when the queue directory is gone. */
function ticketsLeft(path: string): string[] {
  return existsSync(`${path}.queue`) ? readdirSync(`${path}.queue`) : [];
}

async function timed(fn: () => Promise<void>): Promise<number> {
  const start = performance.now();
  await fn();
  return performance.now() - start;
}

/** Claim and release at once. */
async function claimAndRelease(path: string): Promise<void> {
  (await claimProcessLockFair(path, OPTIONS, WAIT))();
}

/** Polls until `predicate` holds, with a bound; a bounded poll, not a sleep the test depends on. */
async function until(predicate: () => boolean, what: string, boundMs = 2000): Promise<void> {
  const deadline = performance.now() + boundMs;
  while (!predicate()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(1);
  }
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(child.pid);
  return child.pid;
}

test("an uncontended claim takes the lock at once and leaves no ticket", async () => {
  const path = lockPath();
  const release = await claimProcessLockFair(path, OPTIONS, WAIT);
  assert.throws(() => claimProcessLock(path, OPTIONS), ProcessLockOccupiedError);
  release();
  assert.ok(!existsSync(`${path}.queue`), "no ticket or queue was created");
});

test("a free lock is not taken past a live earlier ticket until that ticket expires", async () => {
  const path = lockPath();
  const name = plantTicket(path, process.pid, { ageMs: AHEAD_MS });
  await claimAndRelease(path);
  assert.ok(ticketAge(name) > WAIT.waitMs, "claimed past a live earlier ticket");
  assert.deepEqual(ticketsLeft(path), [], "the expired ticket and the queue directory are removed");
});

test("negative control: the same claim succeeds once no ticket is ahead", async () => {
  const path = lockPath();
  await claimAndRelease(path);
});

test("a ticket whose owner process is dead is skipped and retired", async () => {
  const path = lockPath();
  const name = plantTicket(path, deadPid(), {
    ageMs: 1,
    birth: { bootId: randomUUID(), startTicks: "1" },
  });
  assert.ok((await timed(() => claimAndRelease(path))) < FAST_MS, "dead ticket skipped at once");
  assert.ok(!ticketsLeft(path).includes(name), "dead ticket removed");
  assert.ok(!existsSync(`${path}.queue`), "the empty queue directory is removed");
});

test(
  "a ticket whose PID now belongs to a younger process is dead by start time",
  { skip: process.platform !== "linux" },
  async () => {
    const path = lockPath();
    const name = plantTicket(path, process.pid, {
      ageMs: 1,
      birth: liveBirth(process.pid, "1"),
    });
    await claimAndRelease(path);
    assert.ok(!ticketsLeft(path).includes(name));
  },
);

test("a ticket that cannot be verified holds claimants back like a live one until it expires", async () => {
  const path = lockPath();
  const name = plantTicket(path, process.pid, {
    ageMs: AHEAD_MS,
    content: "{not json",
  });
  await claimAndRelease(path);
  assert.ok(ticketAge(name) > WAIT.waitMs, "claimed past an unverifiable ticket");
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
    const name = plantTicket(path, deadPid(), { ageMs: 1, content });
    const release = tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs);
    assert.ok(release, "the dead ticket does not hold a non-waiting claimant back");
    release();
    assert.ok(!ticketsLeft(path).includes(name), "dead ticket removed");
    assert.ok(!existsSync(`${path}.queue`), "the empty queue directory is removed");
  });

test("negative control: a live process's empty ticket (created, not yet written) keeps its place (#393)", () => {
  const path = lockPath();
  const name = plantTicket(path, process.pid, { ageMs: 1, content: "" });
  assert.equal(tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs), undefined);
  assert.deepEqual(ticketsLeft(path), [name], "the live ticket is left alone");
});

test("an empty ticket whose PID cannot be signalled (EPERM) counts: the process exists (#393)", (t) => {
  const path = lockPath();
  const pid = deadPid();
  const name = plantTicket(path, pid, { ageMs: 1, content: "" });
  const kill = process.kill.bind(process);
  let probed = 0;
  t.mock.method(process, "kill", (target: number, signal?: NodeJS.Signals | number) => {
    if (target !== pid) return kill(target, signal);
    probed++;
    throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
  });
  assert.equal(tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs), undefined);
  assert.ok(probed > 0, "the PID in the name was probed");
  assert.deepEqual(ticketsLeft(path), [name], "the ticket is left alone");
});

test("a ticket older than the wait bound no longer holds claimants back", async () => {
  const path = lockPath();
  const name = plantTicket(path, process.pid, {
    ageMs: WAIT.waitMs + 1000,
    content: "{not json",
  });
  await claimAndRelease(path);
  assert.ok(!ticketsLeft(path).includes(name), "an expired ticket is removed");
});

test("a busy lock times out with the occupied error and takes its own ticket back", async () => {
  const path = lockPath();
  const release = claimProcessLock(path, OPTIONS);
  try {
    await assert.rejects(() => claimProcessLockFair(path, OPTIONS, WAIT), /busy/);
    assert.deepEqual(ticketsLeft(path), []);
  } finally {
    release();
  }
});

test("a contended claim waits on a timer: the event loop keeps running until the lock is released", async () => {
  const path = lockPath();
  const held = claimProcessLock(path, OPTIONS);
  let timerFired = false;
  setTimeout(() => {
    timerFired = true;
    held();
  }, 20);
  // A synchronous wait would block that timer and throw "busy" after the bound; this one resolves
  // only once the timer has run and released the lock.
  const release = await claimProcessLockFair(path, OPTIONS, WAIT);
  assert.equal(timerFired, true, "the claim resolved before the loop ran its timer");
  release();
});

test("a waiter whose own ticket vanishes joins the queue again instead of waiting without a place (#192)", async () => {
  const path = lockPath();
  const held = claimProcessLock(path, OPTIONS);
  const ahead = plantTicket(path, process.pid, { ageMs: 1 });
  const wait = { waitMs: 5000, pollMs: 2, headPollMs: 1 };
  const claim = claimProcessLockFair(path, OPTIONS, wait);
  const own = () => ticketsLeft(path).filter((name) => name !== ahead);
  await until(() => own().length === 1, "the waiter to take a ticket");
  const first = own()[0]!;
  // Another claimant expired the ticket (a wall-clock step) or it was removed by hand.
  unlinkSync(join(`${path}.queue`, first));
  await until(() => own().length === 1 && own()[0] !== first, "the waiter to take a new ticket");
  // Ordering still holds: it is behind the live ticket ahead of it, so it does not take the lock.
  unlinkSync(join(`${path}.queue`, ahead));
  held();
  const release = await claim;
  release();
  assert.deepEqual(
    ticketsLeft(path),
    [],
    "the waiter's ticket and the queue directory are removed",
  );
});

test("negative control: a waiter whose ticket is intact keeps the same ticket while it waits", async () => {
  const path = lockPath();
  const held = claimProcessLock(path, OPTIONS);
  const wait = { waitMs: 5000, pollMs: 2, headPollMs: 1 };
  const claim = claimProcessLockFair(path, OPTIONS, wait);
  await until(() => ticketsLeft(path).length === 1, "the waiter to take a ticket");
  const first = ticketsLeft(path)[0]!;
  await delay(30); // many poll rounds at pollMs 2
  assert.deepEqual(ticketsLeft(path), [first], "the ticket was kept, not replaced");
  held();
  (await claim)();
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

test("tryClaimProcessLockFair does not wait: a busy lock gives undefined at once and leaves it untouched", () => {
  const path = lockPath();
  const held = claimProcessLock(path, OPTIONS);
  try {
    const elapsed = performance.now();
    assert.equal(tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs), undefined);
    assert.ok(performance.now() - elapsed < FAST_MS, "no waiting");
    assert.deepEqual(ticketsLeft(path), [], "no ticket was taken");
  } finally {
    held();
  }
});

test("tryClaimProcessLockFair stands back for a live queued ticket, but not for a dead or expired one", () => {
  const path = lockPath();
  const live = plantTicket(path, process.pid, { ageMs: 1 });
  assert.equal(tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs), undefined, "live ticket ahead");
  assert.deepEqual(ticketsLeft(path), [live], "the live ticket is left alone");
  unlinkSync(join(`${path}.queue`, live));
  plantTicket(path, deadPid(), {
    ageMs: 1,
    birth: { bootId: randomUUID(), startTicks: "1" },
  });
  plantTicket(path, process.pid, {
    ageMs: WAIT.waitMs + 1000,
    content: "{not json",
  });
  const release = tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs);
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
  const claim = claimProcessLockFair(
    path,
    { ...OPTIONS },
    { waitMs: 5000, pollMs: 2, headPollMs: 1 },
  );
  await until(() => ticketsLeft(path).length === 1, "the waiter to take a ticket");
  held();
  (await claim)();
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
      claimProcessLockFair(other, OPTIONS, { waitMs: 5000, pollMs: 2, headPollMs: 1 }),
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
    const claim = claimProcessLockFair(path, OPTIONS, { waitMs: 5000, pollMs: 2, headPollMs: 1 });
    await until(() => ticketsLeft(path).length === 1, "the waiter to take a ticket");
    held();
    held = undefined;
    (await claim)();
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
  const ahead = plantTicket(path, process.pid, { ageMs: 1 }); // a waiter is already queued
  const injected = failTicketWrites(t, path, "ENOSPC", 1);
  try {
    await assert.rejects(claimProcessLockFair(path, OPTIONS, WAIT), /ENOSPC: injected/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(injected.count, 1, "the injected failure was hit");
  assert.deepEqual(ticketsLeft(path), [ahead], "only the waiter's own ticket is queued");
  unlinkSync(join(`${path}.queue`, ahead));
  const release = tryClaimProcessLockFair(path, OPTIONS, WAIT.waitMs);
  assert.ok(release, "the next claim does not wait for a leftover ticket");
  release();
});

test("a retried ticket write does not meet the file its failed attempt created (#393)", async (t) => {
  const path = lockPath();
  let held: (() => void) | undefined = claimProcessLock(path, OPTIONS);
  const injected = failTicketWrites(t, path, "EINVAL", 2);
  try {
    const claim = claimProcessLockFair(path, OPTIONS, { waitMs: 5000, pollMs: 2, headPollMs: 1 });
    // A rejected claim (EEXIST) fails the test here instead of leaving the poll to run out.
    await Promise.race([claim, until(() => injected.count === 2, "both injected failures")]);
    held();
    held = undefined;
    (await claim)();
    assert.deepEqual(ticketsLeft(path), []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    held?.();
  }
});
