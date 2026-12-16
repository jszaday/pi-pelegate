// Fair (arrival-ordered) claims: a live earlier ticket holds a claimant back, a proven-dead or expired one does not.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { claimProcessLock, claimProcessLockFair, ProcessLockOccupiedError } from "./lock.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const WAIT = { waitMs: 300, pollMs: 5, headPollMs: 1 };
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

/** Names of the tickets still queued for `path`; none when the queue directory is gone. */
function ticketsLeft(path: string): string[] {
  return existsSync(`${path}.queue`) ? readdirSync(`${path}.queue`) : [];
}

function timed(fn: () => void): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(child.pid);
  return child.pid;
}

test("an uncontended claim takes the lock at once and leaves no ticket", () => {
  const path = lockPath();
  const release = claimProcessLockFair(path, OPTIONS, WAIT);
  assert.throws(() => claimProcessLock(path, OPTIONS), ProcessLockOccupiedError);
  release();
  assert.ok(!existsSync(`${path}.queue`), "no ticket or queue was created");
});

test("a free lock is not taken past a live earlier ticket until that ticket expires", () => {
  const path = lockPath();
  plantTicket(path, process.pid, { ageMs: 1 });
  const elapsed = timed(() => claimProcessLockFair(path, OPTIONS, WAIT)());
  assert.ok(
    elapsed >= WAIT.waitMs * 0.8,
    `claimed after ${elapsed} ms, past a live earlier ticket`,
  );
  assert.deepEqual(ticketsLeft(path), [], "the expired ticket and the queue directory are removed");
});

test("negative control: the same claim succeeds once no ticket is ahead", () => {
  const path = lockPath();
  claimProcessLockFair(path, OPTIONS, WAIT)();
});

test("a ticket whose owner process is dead is skipped and retired", () => {
  const path = lockPath();
  const name = plantTicket(path, deadPid(), {
    ageMs: 1,
    birth: { bootId: randomUUID(), startTicks: "1" },
  });
  assert.ok(
    timed(() => claimProcessLockFair(path, OPTIONS, WAIT)()) < FAST_MS,
    "dead ticket skipped at once",
  );
  assert.ok(!ticketsLeft(path).includes(name), "dead ticket removed");
  assert.ok(!existsSync(`${path}.queue`), "the empty queue directory is removed");
});

test(
  "a ticket whose PID now belongs to a younger process is dead by start time",
  { skip: process.platform !== "linux" },
  () => {
    const path = lockPath();
    const name = plantTicket(path, process.pid, {
      ageMs: 1,
      birth: liveBirth(process.pid, "1"),
    });
    claimProcessLockFair(path, OPTIONS, WAIT)();
    assert.ok(!ticketsLeft(path).includes(name));
  },
);

test("a ticket that cannot be verified holds claimants back like a live one until it expires", () => {
  const path = lockPath();
  const name = plantTicket(path, process.pid, { ageMs: 1, content: "{not json" });
  const elapsed = timed(() => claimProcessLockFair(path, OPTIONS, WAIT)());
  assert.ok(
    elapsed >= WAIT.waitMs * 0.8,
    `claimed after ${elapsed} ms, past an unverifiable ticket`,
  );
  assert.ok(
    !ticketsLeft(path).includes(name),
    "an unverifiable ticket is removed once it is past the wait bound",
  );
});

test("a ticket older than the wait bound no longer holds claimants back", () => {
  const path = lockPath();
  const name = plantTicket(path, process.pid, {
    ageMs: WAIT.waitMs + 1000,
    content: "{not json",
  });
  claimProcessLockFair(path, OPTIONS, WAIT)();
  assert.ok(!ticketsLeft(path).includes(name), "an expired ticket is removed");
});

test("a busy lock times out with the occupied error and takes its own ticket back", () => {
  const path = lockPath();
  const release = claimProcessLock(path, OPTIONS);
  try {
    assert.throws(() => claimProcessLockFair(path, OPTIONS, WAIT), /busy/);
    assert.deepEqual(ticketsLeft(path), []);
  } finally {
    release();
  }
});
