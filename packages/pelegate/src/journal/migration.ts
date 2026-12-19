// One-time initialisation of the journal and the epoch bump (docs/design-mailbox-journal.md 7.3,
// 7.4, 7.6). Pure over two ports: the migration lock (`MigrationLock`, implemented in `store/`) and
// the journal file system. Nothing in a running session calls it yet (slice 6 wires it).
//
// A newer major is reported as `newer-major` and nothing is written (7.3). Raising the one issue
// that names the cause and action, and writing no notices, is the caller's job in slice 6.
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { isFileSystemError, isNotFound, type JournalFs } from "./fs.ts";
import {
  FORMAT_MAJOR,
  FORMAT_MINOR,
  HOST_ID_RULE,
  isHostId,
  isIdentifier,
  isRunId,
  staleHostRecovery,
} from "./format.ts";

const STEP_READ = 2; // pelegate-protocol: hook number of the marker read, in both migrate and bump
const STEP_WRITE_MIGRATING = 3; // pelegate-protocol: migrate hook number: write the migrating marker
const STEP_CREATE_EPOCH = 4; // pelegate-protocol: migrate hook number: create the epoch directory
const STEP_COMMIT = 5; // pelegate-protocol: migrate hook number: rewrite the marker ready
const STEP_RELEASE = 6; // pelegate-protocol: migrate hook number: release the lock
const BUMP_CREATE_EPOCH = 3; // pelegate-protocol: bump hook number: create the new epoch directory
const BUMP_COMMIT = 4; // pelegate-protocol: bump hook number: rewrite the marker ready with the new epoch
const BUMP_RELEASE = 5; // pelegate-protocol: bump hook number: release the lock
const MARKER_FILE = "format.json"; // pelegate-protocol: the marker's name directly under the journal directory
const EPOCH_BYTES = 16; // pelegate-protocol: random bytes of an epoch identifier, rendered as 32 lowercase hex
const GENERATED_EPOCH = /^[0-9a-f]{32}$/; // pelegate-protocol: the only epoch names this migration creates, so the only ones it deletes

export type MarkerState = "migrating" | "ready";

export interface Marker {
  major: number;
  minor: number;
  state: MarkerState;
  epoch: string;
  runId: string;
  hostId: string;
}

/** What the migration lock reports when asked to claim; a handle is returned only when claimed. */
export type MigrationClaim =
  | { kind: "claimed"; release: () => void }
  | { kind: "busy" }
  | { kind: "held-other-host"; hostId: string; runId?: string }
  | { kind: "unverifiable"; cause: string };

/** The journal's migration lock, a non-waiting fair claim whose owner record carries the run and host. */
export interface MigrationLock {
  /** One non-waiting claim stamped with `runId`. */
  tryClaim(runId: string): MigrationClaim;
  /** The run id recorded on the lock's owner right now, or undefined when nobody holds it. */
  readOwnerRun(): string | undefined;
}

export type MigrationFailureStatus =
  | "busy"
  | "held-other-host"
  | "unverifiable"
  | "newer-major"
  | "marker-invalid"
  | "not-ready"
  | "host-id-unavailable"
  | "lost-ownership"
  | "io";

/** A failure always says what went wrong and what to do about it. */
export interface MigrationFailure {
  status: MigrationFailureStatus;
  cause: string;
  action: string;
  /** held-other-host: the host (and run, when known) that holds the lock or the half-done migration. */
  holderHostId?: string;
  holderRunId?: string;
  /** newer-major: the major found and the one this build reads. */
  foundMajor?: number;
  supportedMajor?: number;
}

export interface MigrationReady {
  status: "ready";
  epoch: string;
  /** False when the marker was already ready at this major. */
  migrated: boolean;
  /** The migration committed but the lock could not be released; the next claimant retires it. */
  releaseWarning?: string;
}

export interface BumpDone {
  status: "bumped" | "already-bumped";
  epoch: string;
  /** bumped: the epoch left behind (its directory stays for the retention sweep, store/journal-sweep.ts). */
  previousEpoch?: string;
  releaseWarning?: string;
}

export type MigrationResult = MigrationReady | MigrationFailure;
export type BumpResult = BumpDone | MigrationFailure;

interface CommonOptions {
  journalDir: string;
  /** This host's identifier; it must pass `isHostId` (it names a directory). */
  hostId: string;
  /** A fresh UUID for this attempt; it is stamped on the lock owner and the marker. */
  runId: string;
  lock: MigrationLock;
  fs: JournalFs;
  /** Epoch generator; the default is 32 random lowercase hex. */
  newEpoch?: () => string;
  /** Test seam: runs just before step `n` acts (state is that after steps 1 to n-1). */
  beforeStep?: (n: number) => void;
}

export type MigrateOptions = CommonOptions;
export interface BumpOptions extends CommonOptions {
  /** The epoch the caller saw; a marker already on another epoch means someone else bumped. */
  expectedEpoch: string;
}

export function markerPath(journalDir: string): string {
  return join(journalDir, MARKER_FILE);
}

export function epochPath(journalDir: string, epoch: string): string {
  return join(journalDir, epoch);
}

function defaultEpoch(): string {
  return randomBytes(EPOCH_BYTES).toString("hex");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(
  status: MigrationFailureStatus,
  cause: string,
  action: string,
  extra: Partial<MigrationFailure> = {},
): MigrationFailure {
  return { status, cause, action, ...extra };
}

function io(what: string, error: unknown): MigrationFailure {
  return failure(
    "io",
    `${what} failed: ${message(error)}`,
    "check that the data root is writable and has free space, then restart the session; the next attempt resumes safely",
  );
}

function lostOwnership(what: string): MigrationFailure {
  return failure(
    "lost-ownership",
    `${what}, so another process took over; this run wrote nothing further`,
    "no action needed; the process that took over finishes the work, and the next session start re-checks it",
  );
}

type MarkerRead =
  | { kind: "absent" }
  | { kind: "marker"; marker: Marker }
  | { kind: "failure"; failure: MigrationFailure };

function invalidMarker(path: string, why: string): MarkerRead {
  return {
    kind: "failure",
    failure: failure(
      "marker-invalid",
      `the journal marker ${path} ${why}`,
      "inspect the file; it is never overwritten here. Remove it only once no session runs a journal build",
    ),
  };
}

function readMarker(fs: JournalFs, journalDir: string): MarkerRead {
  const path = markerPath(journalDir);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFile(path));
  } catch (error) {
    if (isNotFound(error)) return { kind: "absent" };
    if (isFileSystemError(error)) return { kind: "failure", failure: io(`reading ${path}`, error) };
    return invalidMarker(path, "is not valid UTF-8");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return invalidMarker(path, "is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return invalidMarker(path, "is not a JSON object");
  const record = value as Record<string, unknown>;
  const major = record.major;
  if (typeof major === "number" && Number.isInteger(major) && major > FORMAT_MAJOR) {
    return {
      kind: "failure",
      failure: failure(
        "newer-major",
        `the journal is format major ${major} and this build reads major ${FORMAT_MAJOR}; it was left untouched`,
        "upgrade this session to a build that reads the newer journal; until then it neither writes nor reads notices, and finds changes by the reconcile scan",
        { foundMajor: major, supportedMajor: FORMAT_MAJOR },
      ),
    };
  }
  if (major !== FORMAT_MAJOR) return invalidMarker(path, `has major ${String(major)}`);
  if (
    !Number.isInteger(record.minor) ||
    (record.minor as number) < 0 ||
    (record.state !== "migrating" && record.state !== "ready") ||
    !isIdentifier(record.epoch) ||
    !isRunId(record.runId) ||
    !isHostId(record.hostId)
  )
    return invalidMarker(path, "lacks a valid minor, state, epoch, runId or hostId");
  return {
    kind: "marker",
    marker: {
      major,
      minor: record.minor as number,
      state: record.state,
      epoch: record.epoch,
      runId: record.runId,
      hostId: record.hostId,
    },
  };
}

function writeMarker(o: CommonOptions, state: MarkerState, epoch: string): void {
  const marker: Marker = {
    major: FORMAT_MAJOR,
    minor: FORMAT_MINOR,
    state,
    epoch,
    runId: o.runId,
    hostId: o.hostId,
  };
  o.fs.writeFileAtomic(markerPath(o.journalDir), new TextEncoder().encode(JSON.stringify(marker)));
}

function checkHostId(hostId: string): MigrationFailure | undefined {
  if (isHostId(hostId)) return undefined;
  return failure(
    "host-id-unavailable",
    `the host identifier "${hostId}" is not usable as a directory name: a host identifier ${HOST_ID_RULE}`,
    "set PELEGATE_HOST_ID to a value that follows that rule, or fix the per-host state file; until then the session writes no notices",
  );
}

function claimFailure(claim: Exclude<MigrationClaim, { kind: "claimed" }>): MigrationFailure {
  switch (claim.kind) {
    case "busy":
      return failure(
        "busy",
        "another process on this host holds the journal migration lock",
        "none; it finishes on its own, and this session retries at its next check",
      );
    case "held-other-host":
      return failure(
        "held-other-host",
        `the journal migration lock is held by host ${claim.hostId}${claim.runId ? ` (run ${claim.runId})` : ""}`,
        `ask that host's owner to finish the migration or remove the lock; ${staleHostRecovery(claim.hostId, "the journal-migration lock directory under the locks directory")}; until then this session writes no notices`,
        { holderHostId: claim.hostId, ...(claim.runId ? { holderRunId: claim.runId } : {}) },
      );
    case "unverifiable":
      return failure(
        "unverifiable",
        `the journal migration lock cannot be verified: ${claim.cause}`,
        "inspect the journal-migration entry under the locks directory and remove it if no pelegate process is running; until then this session writes no notices",
      );
  }
}

/** The lock owner must still name this run before any write. */
function ownsLock(o: CommonOptions): boolean {
  return o.lock.readOwnerRun() === o.runId;
}

/** True when the marker is still the one this run wrote (state, run and epoch). */
function markerIsOurs(
  o: CommonOptions,
  state: MarkerState,
  epoch: string,
): MigrationFailure | undefined {
  const read = readMarker(o.fs, o.journalDir);
  if (read.kind === "failure") return read.failure;
  if (
    read.kind === "marker" &&
    read.marker.state === state &&
    read.marker.epoch === epoch &&
    read.marker.runId === o.runId
  )
    return undefined;
  return lostOwnership("the journal marker no longer names this run");
}

function isDone(
  result: MigrationReady | BumpDone | MigrationFailure,
): result is MigrationReady | BumpDone {
  return (
    result.status === "ready" || result.status === "bumped" || result.status === "already-bumped"
  );
}

/** Claims, runs `body` under the claim, and releases (an unreleasable lock never hides the result). */
function underLock<T extends MigrationReady | BumpDone | MigrationFailure>(
  o: CommonOptions,
  body: () => T,
): T | MigrationFailure {
  const bad = checkHostId(o.hostId);
  if (bad) return bad;
  o.beforeStep?.(1);
  let claim: MigrationClaim;
  try {
    claim = o.lock.tryClaim(o.runId);
  } catch (error) {
    return io("claiming the journal migration lock", error);
  }
  if (claim.kind !== "claimed") return claimFailure(claim);
  let result: T | MigrationFailure;
  try {
    result = body();
  } catch (error) {
    result = io("the journal step", error);
  }
  try {
    claim.release();
  } catch (error) {
    // After a commit the work is done and the next claimant retires the stale lock; before one, the
    // failure already in hand is the more useful report.
    if (isDone(result))
      result.releaseWarning = `the journal migration lock was not released (${message(error)}); the next claimant retires it`;
  }
  return result;
}

/**
 * Initialises the journal once. Steps (7.6): 1 claim; 2 read the marker (ready at this major:
 * done); 3 write it `migrating` with this run and a new epoch; 4 create the epoch directory; 5
 * rewrite it `ready` (the commit point); 6 release. Before each write the lock owner is re-read
 * (still this run) and, from step 4, the marker too; otherwise it stops with `lost-ownership`.
 * Holding the lock proves a previous claimant on this host gone, so a `migrating` marker naming
 * this host is recovered by deleting only that marker's epoch directory and restarting at step 3.
 *
 * When the lock cannot be claimed, a marker already ready at this major is read without it and
 * returned as is: every series open calls this and the claim never waits, so writers opening at once
 * on a ready journal would otherwise fail on each other's claim (`busy`, or `held-other-host` across
 * hosts) and drop their notices for journal.retryMs (#274). The marker is replaced only by rename,
 * so the read sees a whole marker. An uncontended claim still comes first, so a stale lock left by a
 * crash after the commit is retired as before.
 */
export function migrate(o: MigrateOptions): MigrationResult {
  const result = migrateUnderLock(o);
  if (!CLAIM_FAILURES.has(result.status)) return result;
  const read = readMarker(o.fs, o.journalDir);
  return read.kind === "marker" && read.marker.state === "ready"
    ? { status: "ready", epoch: read.marker.epoch, migrated: false }
    : result;
}

/** Outcomes after which a ready marker may still be read without the lock. */
const CLAIM_FAILURES: ReadonlySet<string> = new Set(["busy", "held-other-host", "unverifiable"]);

function migrateUnderLock(o: MigrateOptions): MigrationResult {
  const newEpoch = o.newEpoch ?? defaultEpoch;
  return underLock<MigrationResult>(o, () => {
    o.beforeStep?.(STEP_READ);
    const read = readMarker(o.fs, o.journalDir);
    if (read.kind === "failure") return read.failure;
    if (read.kind === "marker" && read.marker.state === "ready")
      return { status: "ready", epoch: read.marker.epoch, migrated: false };
    const abandoned = read.kind === "marker" ? read.marker : undefined;
    if (abandoned && abandoned.hostId !== o.hostId) {
      // TODO(#256): a migrating marker from a host that is gone blocks every session; forget-host (slice 8) is the way out.
      return failure(
        "held-other-host",
        `the journal migration was started by host ${abandoned.hostId} (run ${abandoned.runId}) and not finished`,
        `ask that host's owner to finish it; ${staleHostRecovery(abandoned.hostId, "the journal marker format.json")}; until then this session writes no notices`,
        { holderHostId: abandoned.hostId, holderRunId: abandoned.runId },
      );
    }

    o.beforeStep?.(STEP_WRITE_MIGRATING);
    if (!ownsLock(o)) return lostOwnership("the migration lock owner no longer names this run");
    if (abandoned) {
      const stillThere = markerIsOurs(
        { ...o, runId: abandoned.runId },
        "migrating",
        abandoned.epoch,
      );
      if (stillThere) return stillThere;
      const removed = removeAbandonedEpoch(o, abandoned.epoch);
      if (removed) return removed;
    }
    // The recovery above can take time; check again just before the write, as every write does.
    if (abandoned && !ownsLock(o))
      return lostOwnership("the migration lock owner no longer names this run");
    const epoch = newEpoch();
    o.fs.mkdir(o.journalDir);
    // No marker re-read before this first write, on purpose: every writer of format.json (migrate,
    // bump, a recovering migrator) writes only while holding this lock, and the lock owner was
    // re-read just above, so a displaced run stops here (it never writes after its own check
    // fails). The one gap, a displacement between that check and this write, is the same
    // check-then-write window every write below has, and it needs a false proof of death
    // (for example another pid namespace sharing the data root and host id).
    writeMarker(o, "migrating", epoch);

    o.beforeStep?.(STEP_CREATE_EPOCH);
    if (!ownsLock(o)) return lostOwnership("the migration lock owner no longer names this run");
    let moved = markerIsOurs(o, "migrating", epoch);
    if (moved) return moved;
    o.fs.mkdir(epochPath(o.journalDir, epoch));
    o.fs.fsyncDir(o.journalDir);

    o.beforeStep?.(STEP_COMMIT);
    if (!ownsLock(o)) return lostOwnership("the migration lock owner no longer names this run");
    moved = markerIsOurs(o, "migrating", epoch);
    if (moved) return moved;
    writeMarker(o, "ready", epoch);

    o.beforeStep?.(STEP_RELEASE);
    return { status: "ready", epoch, migrated: true };
  });
}

/**
 * Deletes the epoch directory of a `migrating` marker written by a dead run on this host. Only a
 * migration-generated name (32 hex) is ever deleted, and only when its real path is a direct child
 * of the journal directory's real path; a symlink or odd name is refused, never followed.
 */
function removeAbandonedEpoch(o: CommonOptions, epoch: string): MigrationFailure | undefined {
  if (!GENERATED_EPOCH.test(epoch))
    return failure(
      "marker-invalid",
      `the migrating marker names epoch "${epoch}", which this migration did not create, so its directory is not deleted`,
      "inspect the journal directory and format.json; remove the marker by hand once no session runs a journal build",
    );
  const target = epochPath(o.journalDir, epoch);
  let realTarget: string;
  try {
    realTarget = o.fs.realpath(target);
  } catch (error) {
    if (isNotFound(error)) return undefined; // the crash came before the directory existed
    return io(`resolving ${target}`, error);
  }
  let realJournal: string;
  try {
    realJournal = o.fs.realpath(o.journalDir);
  } catch (error) {
    return io(`resolving ${o.journalDir}`, error);
  }
  if (dirname(realTarget) !== realJournal || realTarget !== join(realJournal, epoch))
    return failure(
      "io",
      `refusing to delete ${target}: it resolves to ${realTarget}, which is not a direct child of the journal directory`,
      "inspect and remove the entry by hand, then restart the session",
    );
  try {
    o.fs.removeDir(target);
    o.fs.fsyncDir(o.journalDir);
  } catch (error) {
    return io(`removing ${target}`, error);
  }
  return undefined;
}

/**
 * Starts a new epoch (7.4): claim, require `ready` at this major, then create the new epoch
 * directory and rewrite the marker `ready` with it (the commit point; the marker never passes
 * through `migrating`, so other sessions keep following the journal). A marker already on another epoch
 * than `expectedEpoch` means a concurrent bump won: `already-bumped`, nothing written. The old and
 * any stray epoch directories are left for the retention sweep (store/journal-sweep.ts). Steps for `beforeStep`: 1 claim,
 * 2 read the marker, 3 create the directory, 4 rewrite the marker, 5 release.
 */
export function bump(o: BumpOptions): BumpResult {
  const newEpoch = o.newEpoch ?? defaultEpoch;
  return underLock<BumpResult>(o, () => {
    o.beforeStep?.(STEP_READ);
    const read = readMarker(o.fs, o.journalDir);
    if (read.kind === "failure") return read.failure;
    if (read.kind === "absent" || read.marker.state !== "ready")
      return failure(
        "not-ready",
        read.kind === "absent"
          ? "the journal has no marker, so there is no epoch to replace"
          : "the journal migration is not finished",
        "let the migration finish (it runs at session start); the epoch bump retries after it",
      );
    const current = read.marker;
    if (current.epoch !== o.expectedEpoch)
      return { status: "already-bumped", epoch: current.epoch };

    o.beforeStep?.(BUMP_CREATE_EPOCH);
    if (!ownsLock(o)) return lostOwnership("the migration lock owner no longer names this run");
    const epoch = newEpoch();
    const unchanged = markerUnchanged(o, current);
    if (unchanged) return unchanged;
    o.fs.mkdir(epochPath(o.journalDir, epoch));
    o.fs.fsyncDir(o.journalDir);

    o.beforeStep?.(BUMP_COMMIT);
    if (!ownsLock(o)) return lostOwnership("the migration lock owner no longer names this run");
    const still = markerUnchanged(o, current);
    if (still) return still;
    writeMarker(o, "ready", epoch);

    o.beforeStep?.(BUMP_RELEASE);
    return { status: "bumped", epoch, previousEpoch: current.epoch };
  });
}

function markerUnchanged(o: CommonOptions, before: Marker): MigrationFailure | undefined {
  const read = readMarker(o.fs, o.journalDir);
  if (read.kind === "failure") return read.failure;
  if (
    read.kind === "marker" &&
    read.marker.state === "ready" &&
    read.marker.epoch === before.epoch &&
    read.marker.runId === before.runId
  )
    return undefined;
  return lostOwnership("the journal marker changed while this run held the lock");
}
