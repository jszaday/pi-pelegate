// Journal lock owner records: the opt-in runId and hostId fields, and same-host-only displacement.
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
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  acquireProcessLock,
  ProcessLockHeldByOtherHostError,
  ProcessLockOccupiedError,
  ProcessLockUnverifiableError,
  readJournalLockStatus,
  readProcessLockStatus,
  tryClaimProcessLockFair,
} from "./lock.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const HOST = "host-a";
const OTHER_HOST = "host-b";
const WAIT_MS = 1000; // ticket-expiry bound for the non-waiting claim in these tests

function lockPath(): string {
  const root = mkdtempSync(join(tmpdir(), "pelegate-journal-lock-"));
  roots.push(root);
  return join(root, "lock");
}

function ownerRecord(path: string): Record<string, unknown> {
  const [name] = readdirSync(path);
  return JSON.parse(readFileSync(join(path, name!), "utf8")) as Record<string, unknown>;
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  return child.pid;
}

/** Plants a lock as another claimant would have left it: a directory holding one owner file. */
function plant(path: string, record: Record<string, unknown>): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(path, `${record.pid}-${record.id}`), JSON.stringify(record), { mode: 0o600 });
}

const journalOwner = (hostId = HOST) => ({ runId: randomUUID(), hostId });

test("an existing lock name writes exactly pid and id (plus linuxBirth on Linux)", () => {
  const path = lockPath();
  const lease = acquireProcessLock(path);
  const keys = Object.keys(ownerRecord(path)).sort();
  assert.deepEqual(
    keys,
    process.platform === "linux" ? ["id", "linuxBirth", "pid"] : ["id", "pid"],
  );
  lease.release();
});

test("an existing lock name still rejects a journal-shaped record, and the record is left alone", () => {
  const path = lockPath();
  const record = { pid: deadPid(), id: randomUUID(), ...journalOwner() };
  plant(path, record);
  assert.throws(() => acquireProcessLock(path), ProcessLockUnverifiableError);
  assert.throws(() => readProcessLockStatus(path), ProcessLockUnverifiableError);
  assert.deepEqual(ownerRecord(path), record);
});

test("a journal lock writes runId and hostId, reads them back and releases cleanly", () => {
  const path = lockPath();
  const owner = journalOwner();
  const lease = acquireProcessLock(path, { owner });
  const record = ownerRecord(path);
  assert.equal(record.runId, owner.runId);
  assert.equal(record.hostId, owner.hostId);
  assert.deepEqual(
    Object.keys(record).sort(),
    process.platform === "linux"
      ? ["hostId", "id", "linuxBirth", "pid", "runId"]
      : ["hostId", "id", "pid", "runId"],
  );
  const status = readJournalLockStatus(path, HOST);
  assert.deepEqual(status, {
    claim: lease.claim,
    live: true,
    hostId: HOST,
    runId: owner.runId,
  });
  assert.throws(() => readProcessLockStatus(path), ProcessLockUnverifiableError);
  lease.release();
  assert.equal(existsSync(path), false);
  assert.equal(readJournalLockStatus(path, HOST), undefined);
});

test("a status read for another host reports the holder but not liveness", () => {
  const path = lockPath();
  const owner = journalOwner();
  const lease = acquireProcessLock(path, { owner });
  const status = readJournalLockStatus(path, OTHER_HOST);
  assert.equal(status?.hostId, HOST);
  assert.equal(status?.runId, owner.runId);
  assert.equal(status?.live, undefined);
  lease.release();
});

test("a dead same-host holder is displaced", () => {
  const path = lockPath();
  const pid = deadPid();
  plant(path, { pid, id: randomUUID(), ...journalOwner() });
  const owner = journalOwner();
  const lease = acquireProcessLock(path, { owner });
  assert.equal(ownerRecord(path).runId, owner.runId);
  assert.notEqual(ownerRecord(path).pid, pid);
  lease.release();
});

test("a holder recorded for another host is never displaced, even with a dead local pid", () => {
  const path = lockPath();
  const pid = deadPid();
  const holder = { pid, id: randomUUID(), ...journalOwner(OTHER_HOST) };
  plant(path, holder);
  let error: unknown;
  try {
    acquireProcessLock(path, { owner: journalOwner() });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof ProcessLockHeldByOtherHostError);
  assert.ok(error instanceof ProcessLockUnverifiableError);
  assert.deepEqual(error.holder, { hostId: OTHER_HOST, runId: holder.runId, pid });
  assert.match(error.message, new RegExp(OTHER_HOST));
  assert.match(error.message, /pelegate journal forget-host host-b/);
  assert.deepEqual(ownerRecord(path), holder);
});

test("a journal lock record missing the fields is never displaced", () => {
  const path = lockPath();
  const holder = { pid: deadPid(), id: randomUUID() };
  plant(path, holder);
  let error: unknown;
  try {
    acquireProcessLock(path, { owner: journalOwner() });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof ProcessLockUnverifiableError);
  assert.ok(!(error instanceof ProcessLockHeldByOtherHostError));
  assert.deepEqual(ownerRecord(path), holder);
});

test("a live holder on this host is busy, and the non-waiting claim reports it", () => {
  const path = lockPath();
  const first = acquireProcessLock(path, { owner: journalOwner() });
  assert.equal(tryClaimProcessLockFair(path, { owner: journalOwner() }, WAIT_MS), undefined);
  first.release();
  const release = tryClaimProcessLockFair(path, { owner: journalOwner() }, WAIT_MS);
  assert.ok(release);
  release();
});

test("an owner whose runId or hostId could not be read back is refused before any write", () => {
  const path = lockPath();
  assert.throws(
    () => acquireProcessLock(path, { owner: { runId: "not-a-uuid", hostId: HOST } }),
    /runId/,
  );
  assert.throws(
    () => acquireProcessLock(path, { owner: { runId: randomUUID(), hostId: "a/b" } }),
    /hostId/,
  );
  assert.equal(existsSync(path), false);
});

test("a journal owner runId of any RFC 9562 version is accepted and read back; others are refused", () => {
  const v7 = "01890a5d-ac96-774b-bcce-b302099a8057";
  const path = lockPath();
  const lease = acquireProcessLock(path, { owner: { runId: v7, hostId: HOST } });
  assert.equal(ownerRecord(path).runId, v7);
  assert.throws(
    () => acquireProcessLock(path, { owner: { runId: randomUUID(), hostId: HOST } }),
    ProcessLockOccupiedError,
  );
  lease.release();
  for (const bad of [
    "01890a5d-ac96-974b-bcce-b302099a8057", // version 9
    "01890a5d-ac96-774b-7cce-b302099a8057", // variant 0xx
    "00000000-0000-0000-0000-000000000000", // nil
    "01890A5D-AC96-774B-BCCE-B302099A8057", // not lowercase
  ])
    assert.throws(
      () => acquireProcessLock(path, { owner: { runId: bad, hostId: HOST } }),
      /runId/,
      bad,
    );
});

test("a 64-character journal host id is accepted and a 65-character one is refused with the rule", () => {
  const path = lockPath();
  const lease = acquireProcessLock(path, {
    owner: { runId: randomUUID(), hostId: "h".repeat(64) },
  });
  lease.release();
  assert.throws(
    () => acquireProcessLock(path, { owner: { runId: randomUUID(), hostId: "h".repeat(65) } }),
    /1 to 64 characters/,
  );
});

test("a stale owner replaced by a live journal owner mid-claim is contention, not unverifiable", (t) => {
  const path = lockPath();
  const staleId = randomUUID();
  const stalePid = deadPid();
  plant(path, { pid: stalePid, id: staleId, ...journalOwner() });
  const staleFile = `${stalePid}-${staleId}`;
  const live = { pid: process.pid, id: randomUUID(), ...journalOwner() };
  const read = fs.readFileSync;
  let swapped = false;
  // Between the claimant's observation of the stale owner and its read, a live peer takes over.
  t.mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (!swapped && String(file).endsWith(staleFile)) {
      swapped = true;
      fs.unlinkSync(join(path, staleFile));
      writeFileSync(join(path, `${live.pid}-${live.id}`), JSON.stringify(live), { mode: 0o600 });
    }
    return (read as (...a: unknown[]) => unknown)(file, ...rest);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => acquireProcessLock(path, { owner: journalOwner() }),
      ProcessLockOccupiedError,
    );
    assert.equal(swapped, true, "the interleaving ran");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
