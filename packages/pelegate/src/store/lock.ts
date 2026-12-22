// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: storage-path coupling replaced by an explicit locks directory, coordinator admission dropped (out of scope), tunable wait/poll lifted to settings, numeric literals named and annotated (herdsman lock.ts used no proper-lockfile).
import * as fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, join } from "node:path";
import { HOST_ID_RULE, isHostId, isRunId, staleHostRecovery } from "../journal/format.ts";
import { isIncidentalMetadata, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./fs-atomic.ts";

const CLAIM_FIELD_COUNT = 2; // pelegate-protocol: owner record fields {pid, id} on disk
const CLAIM_WITH_BIRTH_FIELD_COUNT = 3; // pelegate-protocol: owner record fields {pid, id, linuxBirth} on disk
const JOURNAL_CLAIM_FIELD_COUNT = 4; // pelegate-protocol: journal owner record fields {pid, id, runId, hostId} on disk
const JOURNAL_CLAIM_WITH_BIRTH_FIELD_COUNT = 5; // pelegate-protocol: journal owner record fields {pid, id, runId, hostId, linuxBirth} on disk
const BIRTH_FIELD_COUNT = 2; // pelegate-protocol: linuxBirth fields {bootId, startTicks} on disk
const GROUP_OTHER_WRITE_BITS = 0o022; // pelegate-protocol: POSIX group/other write permission bits
const STAT_AFTER_COMM_SKIP = 2; // pelegate-protocol: length of ") " closing the comm field in /proc/<pid>/stat
const STAT_START_TICKS_INDEX = 19; // pelegate-protocol: starttime offset after comm in /proc/<pid>/stat (proc(5))
const STAT_MIN_FIELDS = 20; // pelegate-protocol: fields needed to reach starttime in /proc/<pid>/stat
const TICKET_TIME_DIGITS = 15; // pelegate-protocol: zero-padded epoch-ms width of a queue ticket name, so names sort in arrival order
const TICKET_NAME = /^(\d{15})-([1-9]\d*)-([0-9a-f-]{36})$/; // pelegate-protocol: queue ticket name <time>-<pid>-<uuid>
const JOIN_RETRIES = 3; // pelegate-protocol: retries of a ticket write that lost a race with removal of the empty queue directory
const QUEUE_SUFFIX = ".queue"; // pelegate-protocol: waiter queue directory beside a lock directory

export class ProcessLockOccupiedError extends Error {
  readonly code = "PROCESS_LOCK_OCCUPIED";
}

/** A lock whose owner could not be verified (damaged, unreadable or unprovable); callers match this type, not the message. */
export class ProcessLockUnverifiableError extends Error {
  readonly code = "PROCESS_LOCK_UNVERIFIABLE";
}

/** The holder of a journal lock that this host cannot judge: another host's, named so the caller can report it. */
export type ProcessLockHolder = { hostId: string; runId: string; pid: number };

/**
 * A journal lock recorded for another host. Its pid means nothing here, so it is never displaced,
 * live or not; the holder is carried so the caller can name host and run (callers match this type).
 */
export class ProcessLockHeldByOtherHostError extends ProcessLockUnverifiableError {
  readonly holder: ProcessLockHolder;
  constructor(name: string, holder: ProcessLockHolder) {
    super(
      `Unable to verify ${name}: it is held by host ${holder.hostId} (run ${holder.runId}, pid ${holder.pid}) and only that host can show the holder is gone; ask its owner to finish or remove it, or ${staleHostRecovery(holder.hostId, "that lock directory")}`,
    );
    this.holder = holder;
  }
}

export type ProcessLockClaim = { pid: number; id: string };

/**
 * Opt-in owner fields for the journal's own lock names. Existing lock names never set it, so their
 * records stay exactly {pid, id} (plus linuxBirth) and an older build never meets another shape.
 */
export type JournalLockOwner = { runId: string; hostId: string };

/** Lock directories live directly under `locksDir`, which the caller owns and resolves. */
export function assignmentLockPath(locksDir: string, mailbox: string): string {
  return join(locksDir, `assignment-${createHash("sha256").update(mailbox).digest("hex")}`);
}

export function sessionActivationLockPath(locksDir: string, canonicalSessionPath: string): string {
  return join(
    locksDir,
    `session-${createHash("sha256").update(canonicalSessionPath).digest("hex")}`,
  );
}

export function claimAssignmentLock(locksDir: string, mailbox: string): () => void {
  return claimProcessLock(assignmentLockPath(locksDir, mailbox), {
    name: "managed assignment",
    occupiedMessage: "Managed assignment is already changing",
  });
}

export function tryClaimAssignmentLock(
  locksDir: string,
  mailbox: string,
): (() => void) | undefined {
  try {
    return claimAssignmentLock(locksDir, mailbox);
  } catch (error) {
    if (error instanceof ProcessLockOccupiedError) return undefined;
    throw error;
  }
}

/** Wait bounds come from `lock.assignmentWaitMs` and `lock.assignmentPollMs`. */
export type AssignmentWaitOptions = { waitMs: number; pollMs: number };

export async function waitForAssignmentLock(
  locksDir: string,
  mailbox: string,
  wait: AssignmentWaitOptions,
  signal?: AbortSignal,
): Promise<(() => void) | undefined> {
  const deadline = performance.now() + wait.waitMs;
  while (true) {
    signal?.throwIfAborted();
    const release = tryClaimAssignmentLock(locksDir, mailbox);
    if (release) return release;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return undefined;
    await delay(Math.min(wait.pollMs, remaining), undefined, { signal });
  }
}

export function claimSessionActivationLock(
  locksDir: string,
  canonicalSessionPath: string,
): () => void {
  return claimProcessLock(sessionActivationLockPath(locksDir, canonicalSessionPath), {
    name: "session activation",
    occupiedMessage: "The exact Pi session is already being activated",
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type ProcessLockLease = { claim: ProcessLockClaim; release: () => void };
type LockOwner = ProcessLockClaim & {
  runId?: string;
  hostId?: string;
  linuxBirth?: { bootId: string; startTicks: string };
};

type ProcessLockOptions = {
  afterStaleOwnerRemoved?: () => void;
  /** Test seam: runs after the stale owner entry is unlinked, before the empty directory is removed. */
  afterStaleOwnerRetired?: () => void;
  name?: string;
  occupiedMessage?: string;
  verifyIntegrity?: boolean;
  /** Writes and reads the journal owner shape (runId, hostId) and displaces same-host holders only. */
  owner?: JournalLockOwner;
};

export function isProcessLockClaim(value: unknown): value is ProcessLockClaim {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const claim = value as Record<string, unknown>;
  if (
    Object.keys(claim).length !== CLAIM_FIELD_COUNT ||
    !Object.hasOwn(claim, "pid") ||
    !Object.hasOwn(claim, "id") ||
    !Number.isInteger(claim.pid) ||
    (claim.pid as number) <= 0 ||
    typeof claim.id !== "string" ||
    !UUID.test(claim.id)
  )
    return false;
  return true;
}

class UnsafeProcessLockError extends Error {}

function assertProcessLockIntegrity(path: string, directory: boolean): void {
  const stat = fs.lstatSync(path);
  if (
    !(directory ? stat.isDirectory() : stat.isFile()) ||
    (process.getuid &&
      (stat.uid !== process.getuid() || (stat.mode & GROUP_OTHER_WRITE_BITS) !== 0))
  )
    throw new UnsafeProcessLockError(
      `Unsafe process lock ${directory ? "directory" : "owner file"} "${path}"`,
    );
}

function readProcessLockOwner(
  path: string,
  owner: string,
  verifyIntegrity: boolean,
  fileName = owner,
  journal = false,
): LockOwner {
  const ownerPath = join(path, fileName);
  if (verifyIntegrity) {
    assertProcessLockIntegrity(path, true);
    assertProcessLockIntegrity(ownerPath, false);
  }
  const value: unknown = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid process lock claim");
  const record = value as Record<string, unknown>;
  const claim = { pid: record.pid, id: record.id };
  const fieldCount = journal ? JOURNAL_CLAIM_FIELD_COUNT : CLAIM_FIELD_COUNT;
  const withBirthCount = journal
    ? JOURNAL_CLAIM_WITH_BIRTH_FIELD_COUNT
    : CLAIM_WITH_BIRTH_FIELD_COUNT;
  if (
    !isProcessLockClaim(claim) ||
    owner !== `${claim.pid}-${claim.id}` ||
    (Object.keys(record).length !== fieldCount && Object.keys(record).length !== withBirthCount) ||
    (Object.keys(record).length === withBirthCount && !Object.hasOwn(record, "linuxBirth")) ||
    (journal &&
      (!Object.hasOwn(record, "runId") ||
        !Object.hasOwn(record, "hostId") ||
        !isRunId(record.runId) ||
        !isHostId(record.hostId)))
  )
    throw new Error("invalid process lock claim");
  const journalFields = journal
    ? { runId: record.runId as string, hostId: record.hostId as string }
    : {};
  if (Object.hasOwn(record, "linuxBirth")) {
    const birth = record.linuxBirth;
    if (
      !birth ||
      typeof birth !== "object" ||
      Array.isArray(birth) ||
      Object.keys(birth).length !== BIRTH_FIELD_COUNT ||
      typeof (birth as Record<string, unknown>).bootId !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(
        (birth as Record<string, string>).bootId,
      ) ||
      typeof (birth as Record<string, unknown>).startTicks !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test((birth as Record<string, string>).startTicks)
    )
      throw new Error("invalid process lock identity");
    return { ...claim, ...journalFields, linuxBirth: birth as LockOwner["linuxBirth"] };
  }
  return { ...claim, ...journalFields };
}

function readLinuxBirth(pid: number): NonNullable<LockOwner["linuxBirth"]> | undefined {
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  let stat: string;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !processExists(pid)) return undefined;
    throw error;
  }
  const end = stat.lastIndexOf(") ");
  if (end < 0 || !stat.startsWith(`${pid} (`)) throw new Error("Invalid Linux process stat");
  const fields = stat
    .slice(end + STAT_AFTER_COMM_SKIP)
    .trim()
    .split(/\s+/);
  const startTicks = fields[STAT_START_TICKS_INDEX];
  if (
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(bootId) ||
    fields.length < STAT_MIN_FIELDS ||
    !startTicks ||
    !/^(0|[1-9][0-9]*)$/.test(startTicks)
  )
    throw new Error("Invalid Linux process identity");
  return { bootId, startTicks };
}

function processOwnerExists(owner: LockOwner): boolean {
  let exists: boolean;
  try {
    exists = processExists(owner.pid);
  } catch (error) {
    // EPERM: a process with this PID exists but belongs to another user. Whether it is the
    // recorded owner is decided below by the Linux birth record; without that evidence the
    // error stands, so the lock stays unverifiable (fail closed).
    if (
      (error as NodeJS.ErrnoException).code !== "EPERM" ||
      process.platform !== "linux" ||
      !owner.linuxBirth
    )
      throw error;
    exists = true;
  }
  if (!exists) return false;
  if (process.platform !== "linux") return true;
  if (!owner.linuxBirth) throw new Error("Linux lock owner identity is unverifiable");
  const current = readLinuxBirth(owner.pid);
  if (!current) return false;
  return (
    current.bootId === owner.linuxBirth.bootId && current.startTicks === owner.linuxBirth.startTicks
  );
}

/** A record this build could not read back would strand its own release, so refuse it before writing. */
function assertJournalLockOwner(owner: JournalLockOwner): void {
  if (!isRunId(owner.runId))
    throw new Error(
      `Journal lock owner runId "${owner.runId}" is not a lowercase UUID (version 1 to 8); pass the run's UUID so the lock record can be read back`,
    );
  if (!isHostId(owner.hostId))
    throw new Error(
      `Journal lock owner hostId "${owner.hostId}" is not a valid host identifier (a host identifier ${HOST_ID_RULE}); resolve it with the host identity before claiming the lock`,
    );
}

function publicClaim(owner: LockOwner): ProcessLockClaim {
  return { pid: owner.pid, id: owner.id };
}

function ownerMissing(path: string): boolean {
  try {
    fs.lstatSync(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

function lockOwnerEntry(
  path: string,
  verifyIntegrity: boolean,
): { owner: string; metadata: string[] } {
  return observeLockOwner(path, verifyIntegrity, false)!;
}

/**
 * Observe the single owner entry. With allowEmpty, an integrity-valid empty directory (a retired
 * generation awaiting removal) yields undefined.
 */
function observeLockOwner(
  path: string,
  verifyIntegrity: boolean,
  allowEmpty: boolean,
): { owner: string; metadata: string[] } | undefined {
  if (verifyIntegrity) assertProcessLockIntegrity(path, true);
  const entries = fs.readdirSync(path, { withFileTypes: true });
  if (allowEmpty && entries.length === 0) return undefined;
  const owners = entries.filter((entry) => !isIncidentalMetadata(entry));
  if (owners.length !== 1 || !owners[0]!.isFile()) throw new Error("Invalid process lock owner");
  return {
    owner: owners[0]!.name,
    metadata: entries.filter(isIncidentalMetadata).map((entry) => entry.name),
  };
}

function processExists(pid: number): boolean {
  // TODO(#40): liveness is kill(pid, 0) plus boot id and start ticks, so a lock
  // held by a process in another PID namespace (containers sharing a locks directory) looks dead
  // and can be recovered as stale while its holder is alive. Current behavior: same-namespace only.
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function publishClaim(parent: string, claimDir: string, owner: string, payload: string): void {
  // Publish the owner record before the canonical rename so observers never
  // see an empty canonical lock.
  const temporary = join(parent, `.${basename(claimDir)}.${randomUUID()}.tmp`);
  fs.mkdirSync(temporary, PRIVATE_DIR_MODE);
  const temporaryOwner = join(temporary, owner);
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporaryOwner, "wx", PRIVATE_FILE_MODE);
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(temporaryOwner, PRIVATE_FILE_MODE);
    fs.renameSync(temporary, claimDir);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(temporaryOwner);
    } catch {}
    try {
      fs.rmdirSync(temporary);
    } catch {}
  }
}

export function readLiveProcessLock(path: string, name = "process lock"): ProcessLockClaim {
  const { claim, live } = readProcessLockStatus(path, name);
  if (!live) throw new ProcessLockUnverifiableError(`Unable to verify ${name}`);
  return claim;
}

export function readProcessLockStatus(
  path: string,
  name = "process lock",
  verifyIntegrity = false,
): { claim: ProcessLockClaim; live: boolean } {
  const verifyMessage = `Unable to verify ${name}`;
  let owner: string;
  try {
    ({ owner } = lockOwnerEntry(path, verifyIntegrity));
  } catch (error) {
    throw new ProcessLockUnverifiableError(verifyMessage, { cause: error });
  }
  try {
    const record = readProcessLockOwner(path, owner, verifyIntegrity);
    return { claim: publicClaim(record), live: processOwnerExists(record) };
  } catch (error) {
    throw new ProcessLockUnverifiableError(verifyMessage, { cause: error });
  }
}

/**
 * Observe an optional lock. An absent or integrity-valid empty directory holds no owner (an empty
 * directory is a retired generation, see acquireProcessLock) and yields undefined; any other
 * unverifiable state still throws.
 */
export function readOptionalProcessLockStatus(
  path: string,
  name = "process lock",
  verifyIntegrity = false,
): { claim: ProcessLockClaim; live: boolean } | undefined {
  if (!fs.lstatSync(path, { throwIfNoEntry: false })) return undefined;
  try {
    if (!observeLockOwner(path, verifyIntegrity, true)) return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ProcessLockUnverifiableError(`Unable to verify ${name}`, { cause: error });
  }
  return readProcessLockStatus(path, name, verifyIntegrity);
}

/**
 * Observe a journal lock (one acquired with `owner`): the holder's host and run, and whether its
 * process is alive when it is recorded for `localHostId`; `live` is undefined for another host's
 * holder, whose pid says nothing here. Absent or retired locks yield undefined; a record that is not
 * in the journal shape throws ProcessLockUnverifiableError.
 */
export function readJournalLockStatus(
  path: string,
  localHostId: string,
  name = "journal lock",
  verifyIntegrity = false,
):
  | { claim: ProcessLockClaim; live: boolean | undefined; hostId: string; runId: string }
  | undefined {
  if (!fs.lstatSync(path, { throwIfNoEntry: false })) return undefined;
  try {
    const observation = observeLockOwner(path, verifyIntegrity, true);
    if (!observation) return undefined;
    const record = readProcessLockOwner(path, observation.owner, verifyIntegrity, undefined, true);
    const hostId = record.hostId!;
    return {
      claim: publicClaim(record),
      live: hostId === localHostId ? processOwnerExists(record) : undefined,
      hostId,
      runId: record.runId!,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ProcessLockUnverifiableError(`Unable to verify ${name}`, { cause: error });
  }
}

/** Observe an optional lock beneath an already validated Manager authority path. */
export function readManagerLockStatus(path: string, name = "Manager supervision lease") {
  return readOptionalProcessLockStatus(path, name, true);
}

export function acquireProcessLock(
  path: string,
  options: ProcessLockOptions = {},
): ProcessLockLease {
  const name = options.name ?? "process lock";
  const verifyIntegrity = options.verifyIntegrity ?? false;
  const verifyMessage = `Unable to verify ${name}`;
  const occupiedMessage =
    options.occupiedMessage ?? `${name[0].toUpperCase()}${name.slice(1)} is in progress`;
  const recoverMessage = `Unable to recover ${name}`;
  const parent = dirname(path);
  fs.mkdirSync(parent, { recursive: true, mode: PRIVATE_DIR_MODE });
  fs.chmodSync(parent, PRIVATE_DIR_MODE);
  const claimDir = path;
  const journalOwner = options.owner;
  if (journalOwner) assertJournalLockOwner(journalOwner);
  const claim: ProcessLockClaim = { pid: process.pid, id: randomUUID() };
  const identity: ProcessLockClaim & Partial<JournalLockOwner> = journalOwner
    ? { ...claim, runId: journalOwner.runId, hostId: journalOwner.hostId }
    : claim;
  const lockOwner: LockOwner =
    process.platform === "linux"
      ? { ...identity, linuxBirth: readLinuxBirth(process.pid)! }
      : identity;
  const owner = `${claim.pid}-${claim.id}`;
  const payload = JSON.stringify(lockOwner);
  const ownerPath = join(claimDir, owner);
  const lease: ProcessLockLease = {
    claim,
    release: () =>
      releaseProcessLock(claimDir, ownerPath, claim, name, verifyIntegrity, journalOwner),
  };

  // Any other unreadable, unsafe, or multi-owner state is ambiguous and must not be replaced. An
  // integrity-valid empty directory is a retired generation and is replaceable; the integrity
  // check runs here, before any publication.
  try {
    observeLockOwner(claimDir, verifyIntegrity, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new ProcessLockUnverifiableError(verifyMessage, { cause: error });
  }

  try {
    // Publish the complete claim with one rename.  In particular, never
    // create the canonical directory before its owner record exists.
    publishClaim(parent, claimDir, owner, payload);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM") throw error;
    let observation: ReturnType<typeof observeLockOwner>;
    try {
      observation = observeLockOwner(claimDir, verifyIntegrity, true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new ProcessLockOccupiedError(occupiedMessage);
      throw new ProcessLockUnverifiableError(verifyMessage, { cause: error });
    }
    if (!observation) {
      // Retired generation: only an empty directory is removed, never a claim.
      removeEmptyClaimDir(claimDir, recoverMessage);
      publishAfterRecovery(parent, claimDir, owner, payload, occupiedMessage);
      return lease;
    }
    const { owner: observedOwner, metadata } = observation;
    let staleOwner: LockOwner;
    try {
      staleOwner = readProcessLockOwner(
        claimDir,
        observedOwner,
        verifyIntegrity,
        undefined,
        journalOwner !== undefined,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        let currentOwner: string;
        try {
          const current = observeLockOwner(claimDir, verifyIntegrity, true);
          // Retired by a concurrent recovery; that is contention.
          if (!current) throw new ProcessLockOccupiedError(occupiedMessage);
          currentOwner = current.owner;
        } catch (checkError) {
          if (checkError instanceof ProcessLockOccupiedError) throw checkError;
          if ((checkError as NodeJS.ErrnoException).code === "ENOENT")
            throw new ProcessLockOccupiedError(occupiedMessage);
          throw new ProcessLockUnverifiableError(verifyMessage, { cause: checkError });
        }

        if (currentOwner !== observedOwner) {
          try {
            readProcessLockOwner(
              claimDir,
              currentOwner,
              verifyIntegrity,
              undefined,
              journalOwner !== undefined,
            );
          } catch (checkError) {
            // The new owner was released between observation and read: contention, not damage.
            if ((checkError as NodeJS.ErrnoException).code === "ENOENT")
              throw new ProcessLockOccupiedError(occupiedMessage);
            throw new ProcessLockUnverifiableError(verifyMessage, { cause: checkError });
          }

          throw new ProcessLockOccupiedError(occupiedMessage);
        }
      }
      throw new ProcessLockUnverifiableError(verifyMessage, { cause: error });
    }
    // A journal lock recorded for another host is judged by nobody here: its pid is meaningless.
    if (journalOwner && staleOwner.hostId !== journalOwner.hostId)
      throw new ProcessLockHeldByOtherHostError(name, {
        hostId: staleOwner.hostId!,
        runId: staleOwner.runId!,
        pid: staleOwner.pid,
      });
    try {
      if (processOwnerExists(staleOwner)) throw new ProcessLockOccupiedError(occupiedMessage);
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError) throw error;
      throw new ProcessLockUnverifiableError(verifyMessage, { cause: error });
    }
    // Retire exactly the verified generation. Its owner entry name is unique to that generation
    // (`<pid>-<uuid>`, never rewritten), so this cannot remove a replacement; a replaced or already
    // retired generation is contention. The directory is never moved.
    try {
      unlinkMetadata(claimDir, metadata);
      fs.unlinkSync(join(claimDir, observedOwner));
    } catch (removeError) {
      if ((removeError as NodeJS.ErrnoException).code === "ENOENT")
        throw new ProcessLockOccupiedError(occupiedMessage);
      throw new Error(recoverMessage, { cause: removeError });
    }
    // The empty directory left here is a recoverable tombstone.
    options.afterStaleOwnerRetired?.();
    removeEmptyClaimDir(claimDir, recoverMessage);
    options.afterStaleOwnerRemoved?.();
    publishAfterRecovery(parent, claimDir, owner, payload, occupiedMessage);
  }
  return lease;
}

/**
 * Remove an empty claim directory. rmdir succeeds only on an empty directory, so a populated (live)
 * generation is never affected. Failures that mean someone else changed or still uses the directory
 * are left to the caller's conditional publication, which reports contention.
 */
function removeEmptyClaimDir(claimDir: string, recoverMessage: string): void {
  try {
    fs.rmdirSync(claimDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code !== "ENOENT" &&
      code !== "ENOTEMPTY" &&
      code !== "EEXIST" &&
      code !== "EPERM" &&
      code !== "EBUSY" &&
      code !== "EACCES"
    )
      throw new Error(recoverMessage, { cause: error });
  }
}

function publishAfterRecovery(
  parent: string,
  claimDir: string,
  owner: string,
  payload: string,
  occupiedMessage: string,
): void {
  try {
    publishClaim(parent, claimDir, owner, payload);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM")
      throw new ProcessLockOccupiedError(occupiedMessage);
    throw error;
  }
}

export function claimProcessLock(path: string, options: ProcessLockOptions = {}): () => void {
  return acquireProcessLock(path, options).release;
}

/**
 * Wait bounds for a fair claim: `lock.assignmentWaitMs`, `lock.assignmentPollMs` (a claimant behind
 * others) and `lock.queueHeadPollMs` (the oldest ticket, which takes the lock next).
 */
/** The queue directory of waiters beside `lockPath` (one definition, for the lock and for tests). */
export function lockQueuePath(lockPath: string): string {
  return `${lockPath}${QUEUE_SUFFIX}`;
}

export type FairClaimWait = { waitMs: number; pollMs: number; headPollMs: number };

/**
 * Claim a lock in arrival order, waiting while it is busy. The wait is a timer, so the event loop
 * keeps running; the claim itself is synchronous, so a caller that runs its critical section in
 * the same tick as the returned promise resolves (no await between them) holds the lock for the
 * section alone, not for event-loop latency. A claim that finds the
 * lock busy takes a ticket in the queue directory beside the lock; while any live ticket is older
 * than its own, a claimant (a new arrival or a releaser coming straight back) queues behind it
 * instead of taking the lock, so a waiter cannot starve behind a releaser that re-grabs. Without
 * a queue the cost is one stat and no timer. The queue is files, so it holds across processes. A
 * ticket is skipped only when its owner is proven dead (the recorded PID plus start time, or no
 * process with the PID in its name when the record cannot be read) or it is older than the wait
 * bound, which no live waiter outlasts; one that cannot be verified still counts. A waiter whose
 * own ticket vanished (expired by a claimant whose wall clock stepped forward, or removed by hand)
 * takes a new ticket and queues again from the back rather than waiting without a place. Waiters
 * poll without jitter: the ticket order already decides who claims next, so there is no stampede
 * for jitter to spread.
 * Rejects with ProcessLockOccupiedError once `wait.waitMs` has passed.
 * Precedent: ticket (bakery) ordering; proper-lockfile retries without ordering, which is the
 * starvation this removes.
 */
export async function claimProcessLockFair(
  path: string,
  options: ProcessLockOptions,
  wait: FairClaimWait,
): Promise<() => void> {
  const queue = lockQueuePath(path);
  const deadline = performance.now() + wait.waitMs;
  let ticket: string | undefined;
  try {
    for (;;) {
      const view = queueView(queue, ticket, wait.waitMs);
      // Own ticket set but missing from the listing: it was removed under us. Re-join below.
      if (ticket !== undefined && !view.ownListed) ticket = undefined;
      const head = view.head;
      if (head === undefined || head === ticket) {
        try {
          return claimProcessLock(path, options);
        } catch (error) {
          if (!(error instanceof ProcessLockOccupiedError)) throw error;
        }
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0)
        throw new ProcessLockOccupiedError(
          options.occupiedMessage ?? `${options.name ?? "process lock"} is in progress`,
        );
      ticket ??= joinQueue(queue);
      await delay(Math.min(head === ticket ? wait.headPollMs : wait.pollMs, remaining));
    }
  } finally {
    if (ticket) {
      leaveQueue(queue, ticket);
      try {
        fs.rmdirSync(queue);
      } catch {}
    }
  }
}

/**
 * One non-waiting claim in the same order: undefined when the lock is busy or a live ticket is
 * queued for it (a writer is waiting, so it is not this caller's turn), the release otherwise.
 * Never takes a ticket and never sleeps. `waitMs` is the wait bound that expires stale tickets.
 */
export function tryClaimProcessLockFair(
  path: string,
  options: ProcessLockOptions,
  waitMs: number,
): (() => void) | undefined {
  if (queueView(lockQueuePath(path), undefined, waitMs).head !== undefined) return undefined;
  try {
    return claimProcessLock(path, options);
  } catch (error) {
    if (error instanceof ProcessLockOccupiedError) return undefined;
    throw error;
  }
}

function currentOwner(claim: ProcessLockClaim): LockOwner {
  return process.platform === "linux"
    ? { ...claim, linuxBirth: readLinuxBirth(process.pid)! }
    : claim;
}

function joinQueue(queue: string): string {
  const claim: ProcessLockClaim = { pid: process.pid, id: randomUUID() };
  const name = `${String(Date.now()).padStart(TICKET_TIME_DIGITS, "0")}-${claim.pid}-${claim.id}`;
  const payload = JSON.stringify(currentOwner(claim));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.mkdirSync(queue, { recursive: true, mode: PRIVATE_DIR_MODE });
      fs.writeFileSync(join(queue, name), payload, { flag: "wx", mode: PRIVATE_FILE_MODE });
      return name;
    } catch (error) {
      // A write that failed after creating the file (ENOSPC, say) would leave an empty ticket that
      // counts as this live process's, and would fail the retry with EEXIST (#393). The name holds
      // a UUID made in this call, so whatever has it is ours, on EEXIST too.
      leaveQueue(queue, name);
      // A claimant that found the queue empty removed the directory between mkdir and the write, or
      // while mkdir (which finds it existing, then stats it) was looking at it. macOS reports the
      // create-in-a-directory-being-removed race as EINVAL (reproduced, #304); retry both.
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "ENOENT" && code !== "EINVAL") || attempt >= JOIN_RETRIES) throw error;
    }
  }
}

function leaveQueue(queue: string, ticket: string): void {
  try {
    fs.unlinkSync(join(queue, ticket));
  } catch {}
}

/** The queue as one claimant sees it: the oldest ticket that counts, and whether its own is listed. */
type QueueView = { head: string | undefined; ownListed: boolean };
const EMPTY_QUEUE: QueueView = { head: undefined, ownListed: false };

/**
 * The oldest ticket that still counts, or undefined if none. Tickets passed on the way are
 * unlinked: one whose owner is proven dead, and one older than the wait bound (no live waiter
 * outlasts it, and a waiter that did would only fail its own unlink). An empty queue directory is
 * removed, best effort, so an idle lock leaves nothing behind and the uncontended path is one stat.
 * `ownListed` is false when `own` is not in the listing.
 */
function queueView(queue: string, own: string | undefined, waitMs: number): QueueView {
  if (!fs.statSync(queue, { throwIfNoEntry: false })) return EMPTY_QUEUE;
  let names: string[];
  try {
    names = fs.readdirSync(queue).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_QUEUE;
    throw error;
  }
  const now = Date.now();
  let head: string | undefined;
  for (const name of names) {
    const match = TICKET_NAME.exec(name);
    if (!match) continue;
    if (name === own) return { head: head ?? name, ownListed: true };
    if (head !== undefined) continue; // keep scanning only to find our own ticket
    const [, time, pid, uuid] = match;
    if (now - Number(time) > waitMs || ticketOwnerDead(queue, name, Number(pid), uuid!)) {
      leaveQueue(queue, name);
      continue;
    }
    head = name;
    if (own === undefined) break;
  }
  if (head === undefined) {
    try {
      fs.rmdirSync(queue);
    } catch {}
  }
  return { head, ownListed: false };
}

/**
 * True only on proof: no process matches the record's PID and start time or, when the record proves
 * nothing, no process has the PID in the ticket's name. A waiter killed between creating its ticket
 * and writing the record leaves an empty one (#393). A live waiter between those two steps has a
 * live PID, so its ticket counts; so does one whose PID was reused, until the wait bound.
 */
function ticketOwnerDead(queue: string, name: string, pid: number, uuid: string): boolean {
  try {
    return !processOwnerExists(readProcessLockOwner(queue, `${pid}-${uuid}`, false, name));
  } catch {
    try {
      return !processExists(pid);
    } catch {
      return false; // EPERM: the PID is in use by another user's process
    }
  }
}

function releaseProcessLock(
  claimDir: string,
  ownerPath: string,
  claim: ProcessLockClaim,
  name: string,
  verifyIntegrity: boolean,
  journalOwner?: JournalLockOwner,
): void {
  let owner: string;
  try {
    ({ owner } = lockOwnerEntry(claimDir, verifyIntegrity));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    if (error instanceof UnsafeProcessLockError)
      throw new ProcessLockUnverifiableError(`Unable to verify ${name} ownership`, {
        cause: error,
      });
    // A lease whose owner has already disappeared or been replaced must not
    // affect the current lock generation.
    try {
      if (ownerMissing(ownerPath)) return;
    } catch (missing) {
      throw new ProcessLockUnverifiableError(`Unable to verify ${name} ownership`, {
        cause: missing,
      });
    }
    throw new ProcessLockUnverifiableError(`Unable to verify ${name} ownership`, { cause: error });
  }
  if (owner !== basename(ownerPath)) {
    try {
      if (ownerMissing(ownerPath)) return;
    } catch (error) {
      throw new ProcessLockUnverifiableError(`Unable to verify ${name} ownership`, {
        cause: error,
      });
    }
    throw new Error(`${name[0].toUpperCase()}${name.slice(1)} ownership changed`);
  }
  let current: LockOwner;
  try {
    current = readProcessLockOwner(
      claimDir,
      basename(ownerPath),
      verifyIntegrity,
      undefined,
      journalOwner !== undefined,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && ownerMissing(ownerPath)) return;
    throw new ProcessLockUnverifiableError(`Unable to verify ${name} ownership`, { cause: error });
  }
  if (
    current.pid !== claim.pid ||
    current.id !== claim.id ||
    (journalOwner && current.runId !== journalOwner.runId)
  )
    throw new Error(`${name[0].toUpperCase()}${name.slice(1)} ownership changed`);
  // Retire the complete claim before cleanup; a new canonical owner may follow.
  const retired = join(dirname(claimDir), `.${basename(claimDir)}.${randomUUID()}.released`);
  fs.renameSync(claimDir, retired);
  let retiredOwner: string;
  let metadata: string[];
  try {
    ({ owner: retiredOwner, metadata } = lockOwnerEntry(retired, verifyIntegrity));
    if (retiredOwner !== basename(ownerPath)) throw new Error("Process lock owner changed");
    const relocated = readProcessLockOwner(
      retired,
      retiredOwner,
      verifyIntegrity,
      undefined,
      journalOwner !== undefined,
    );
    if (relocated.pid !== claim.pid || relocated.id !== claim.id)
      throw new Error("Process lock generation changed");
  } catch (error) {
    throw new ProcessLockUnverifiableError(`Unable to verify ${name} ownership`, { cause: error });
  }
  unlinkMetadata(retired, metadata);
  fs.unlinkSync(join(retired, retiredOwner));
  try {
    fs.rmdirSync(retired);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
  }
}

function unlinkMetadata(path: string, entries: string[]): void {
  for (const entry of entries) {
    try {
      fs.unlinkSync(join(path, entry));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
