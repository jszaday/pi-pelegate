// The journal migration lock: its name and the port adapter over the store's process lock.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { createMigrationLock, journalMigrationLockPath } from "./journal-lock.ts";
import { assignmentLockPath, sessionActivationLockPath } from "./lock.ts";

const HOST = "host-a";
const TICKET_WAIT_MS = 1000;

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function locksDir(): string {
  const root = mkdtempSync(join(tmpdir(), "pelegate-journal-lock-adapter-"));
  roots.push(root);
  return join(root, "locks");
}

function plant(locks: string, record: Record<string, unknown>): void {
  const dir = journalMigrationLockPath(locks);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${record.pid}-${record.id}`), JSON.stringify(record), { mode: 0o600 });
}

const deadPid = (): number => spawnSync(process.execPath, ["-e", ""]).pid;

test("the migration lock name sits directly under the locks directory and matches no existing lock name", () => {
  const locks = locksDir();
  const path = journalMigrationLockPath(locks);
  assert.equal(dirname(path), locks);
  const name = basename(path);
  assert.equal(name, "journal-migration");
  assert.notEqual(name, "retention-sweep");
  assert.ok(!name.startsWith("assignment-") && !name.startsWith("session-"));
  assert.notEqual(path, assignmentLockPath(locks, "journal-migration"));
  assert.notEqual(path, sessionActivationLockPath(locks, "journal-migration"));
});

test("a claim stamps the run, a second claimant is busy, and release frees the lock", () => {
  const locks = locksDir();
  const lock = createMigrationLock({ locksDir: locks, hostId: HOST, ticketWaitMs: TICKET_WAIT_MS });
  assert.equal(lock.readOwnerRun(), undefined);
  const run = randomUUID();
  const claim = lock.tryClaim(run);
  assert.equal(claim.kind, "claimed");
  assert.equal(lock.readOwnerRun(), run);
  assert.deepEqual(lock.tryClaim(randomUUID()), { kind: "busy" });
  assert.equal(lock.readOwnerRun(), run);
  if (claim.kind === "claimed") claim.release();
  assert.equal(lock.readOwnerRun(), undefined);
  assert.equal(lock.tryClaim(randomUUID()).kind, "claimed");
});

test("a dead same-host holder is displaced, a dead other-host holder is reported, never displaced", () => {
  const locks = locksDir();
  const lock = createMigrationLock({ locksDir: locks, hostId: HOST, ticketWaitMs: TICKET_WAIT_MS });
  plant(locks, { pid: deadPid(), id: randomUUID(), runId: randomUUID(), hostId: HOST });
  const claim = lock.tryClaim(randomUUID());
  assert.equal(claim.kind, "claimed");
  if (claim.kind === "claimed") claim.release();

  const other = locksDir();
  const holderRun = randomUUID();
  plant(other, { pid: deadPid(), id: randomUUID(), runId: holderRun, hostId: "host-b" });
  const foreign = createMigrationLock({
    locksDir: other,
    hostId: HOST,
    ticketWaitMs: TICKET_WAIT_MS,
  });
  assert.deepEqual(foreign.tryClaim(randomUUID()), {
    kind: "held-other-host",
    hostId: "host-b",
    runId: holderRun,
  });
  assert.equal(foreign.readOwnerRun(), holderRun);
});

test("a holder record without the journal fields is unverifiable and never displaced", () => {
  const locks = locksDir();
  plant(locks, { pid: deadPid(), id: randomUUID() });
  const lock = createMigrationLock({ locksDir: locks, hostId: HOST, ticketWaitMs: TICKET_WAIT_MS });
  const claim = lock.tryClaim(randomUUID());
  assert.equal(claim.kind, "unverifiable");
  assert.ok(claim.kind === "unverifiable" && claim.cause.length > 0);
  assert.throws(() => lock.readOwnerRun(), /journal migration lock/);
});
