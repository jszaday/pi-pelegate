// The retention sweep lease: of the owner sessions sharing one data root, one runs the sweep per
// interval and the others skip it, so N sessions no longer repeat the same whole-store walk N times an
// hour. Built from the store's own process-lock primitive (an atomically published lock directory
// whose owner record carries the pid, the run id and, on Linux, the process start time) and a stamp
// file recording the last completed sweep.
//
// Taking the lease: skip when the stamp says a sweep started less than half an interval ago; otherwise take
// the lock, look at the stamp again (another session may have finished between the two), run, write the
// stamp, release. A lock whose holder is gone is taken over by `acquireProcessLock`, which proves the
// holder dead (pid and start time) before it retires the record. A holder that is alive is never
// displaced, however long it holds: nothing is killed and nothing is stolen, the session skips and says
// so. A sweep that throws or is aborted writes no stamp, so the next tick (any session) retries; one that
// finishes with problems of its own (the caller folds them into its report) is a completed sweep.

import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { Clock, Logger } from "../ports/runtime.ts";
import type { SweepLeaseOutcome } from "../ports/store.ts";
import { writeFileAtomically } from "./fs-atomic.ts";
import {
  acquireProcessLock,
  ProcessLockOccupiedError,
  ProcessLockUnverifiableError,
  readOptionalProcessLockStatus,
} from "./lock.ts";
import { isNotFound } from "./paths.ts";

const LOCK_NAME = "retention-sweep"; // pelegate-protocol: lock directory of the retention sweep lease, under locks/
const SAME_INTERVAL_DIVISOR = 2; // pelegate-protocol: a sweep this recent (a fraction of the interval) counts as this interval's
const STAMP_NAME = "retention-sweep.json"; // pelegate-protocol: stamp of the last completed retention sweep, under locks/

export interface SweepLeaseOptions {
  /** The store's locks directory, shared by every process using the data root. */
  locksDir: string;
  clock: Clock;
  logger?: Logger;
}

/** What the stamp holds: when the last completed sweep started and who ran it. */
interface Stamp {
  startedAt: number;
  completedAt: number;
  pid: number;
  runId: string;
}

export class FileSweepLease {
  readonly #o: SweepLeaseOptions;
  readonly #lock: string;
  readonly #stamp: string;

  constructor(options: SweepLeaseOptions) {
    this.#o = options;
    this.#lock = join(options.locksDir, LOCK_NAME);
    this.#stamp = join(options.locksDir, STAMP_NAME);
  }

  async run<T>(intervalMs: number, sweep: () => Promise<T>): Promise<SweepLeaseOutcome<T>> {
    const recent = this.#recentSweep(intervalMs);
    if (recent) return skipped(recent);
    let lease: ReturnType<typeof acquireProcessLock>;
    try {
      lease = acquireProcessLock(this.#lock, {
        name: "retention sweep lease",
        occupiedMessage: "Another session is running the retention sweep",
      });
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError) return this.#occupied(intervalMs);
      if (error instanceof ProcessLockUnverifiableError)
        return skipped(
          `the retention sweep lease at ${this.#lock} cannot be verified (${causeOf(error)}), so this session skips its sweep; if no pelegate session is sweeping, remove that directory by hand`,
          true,
        );
      throw error;
    }
    let outcome: SweepLeaseOutcome<T>;
    try {
      // Another session may have completed a sweep between the check above and the claim.
      const again = this.#recentSweep(intervalMs);
      if (again) outcome = skipped(again);
      else {
        const startedAt = this.#o.clock.now();
        const value = await sweep();
        this.#writeStamp({
          startedAt,
          completedAt: this.#o.clock.now(),
          pid: lease.claim.pid,
          runId: lease.claim.id,
        });
        outcome = { ran: true, value };
      }
    } catch (error) {
      // The sweep's own failure wins; a release failure on top of it is only logged.
      this.#release(lease);
      throw error;
    }
    const releaseFailure = this.#release(lease);
    return releaseFailure !== undefined && outcome.ran ? { ...outcome, releaseFailure } : outcome;
  }

  /** Releases the lease; the failure's cause when it could not be (ownership changed or unverifiable), else undefined. */
  #release(lease: { release: () => void }): string | undefined {
    try {
      lease.release();
      return undefined;
    } catch (error) {
      const cause = causeOf(error);
      this.#o.logger?.warn(
        `could not release the retention sweep lease at ${this.#lock} (${cause})`,
      );
      return cause;
    }
  }

  /** A reason to skip when a completed sweep started less than `intervalMs` ago, else undefined. */
  #recentSweep(intervalMs: number): string | undefined {
    const stamp = this.#readStamp();
    const now = this.#o.clock.now();
    // A stamp from the future (the wall clock stepped back) proves nothing about this interval.
    if (stamp === undefined || stamp.startedAt > now) return undefined;
    // Half an interval, not a whole one: a session's own next tick comes one interval after the tick
    // that started its last sweep, which is a little before the stamp's start time, so a whole-interval
    // window would make a lone session skip every other tick.
    if (now - stamp.startedAt >= intervalMs / SAME_INTERVAL_DIVISOR) return undefined;
    return `another session (pid ${stamp.pid}, run ${stamp.runId}) swept this data root at ${new Date(stamp.startedAt).toISOString()}, less than half an interval ago`;
  }

  #occupied<T>(intervalMs: number): SweepLeaseOutcome<T> {
    let holder = "another session";
    let heldMs = 0;
    try {
      const status = readOptionalProcessLockStatus(this.#lock, "retention sweep lease");
      if (status) holder = `session pid ${status.claim.pid}, run ${status.claim.id}`;
      // The directory's mtime is the file system's clock, so it is compared with the real one.
      heldMs = Date.now() - lstatSync(this.#lock).mtimeMs;
    } catch {
      // The holder released, or its record cannot be read: the plain reason below still holds.
    }
    if (heldMs > intervalMs)
      return skipped(
        `${holder} has held the retention sweep lease for over one interval and is still alive; this session skips its sweep. If that session is stuck, close it; pelegate does not take the lease from a live holder`,
        true,
      );
    return skipped(`${holder} is running the retention sweep for this data root`);
  }

  #readStamp(): Stamp | undefined {
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(this.#stamp, "utf8"));
    } catch (error) {
      // Absent or damaged: no proof of a recent sweep, so a sweep runs and rewrites it.
      if (!isNotFound(error))
        this.#o.logger?.warn(
          `retention sweep stamp ${this.#stamp} is unreadable; it is rewritten after the next sweep`,
        );
      return undefined;
    }
    const s = value as Partial<Stamp> | null;
    if (
      typeof s !== "object" ||
      s === null ||
      !Number.isFinite(s.startedAt) ||
      !Number.isFinite(s.completedAt) ||
      !Number.isInteger(s.pid) ||
      typeof s.runId !== "string"
    )
      return undefined;
    return s as Stamp;
  }

  #writeStamp(stamp: Stamp): void {
    try {
      writeFileAtomically(this.#stamp, JSON.stringify(stamp));
    } catch (error) {
      // The sweep itself succeeded; without the stamp another session may sweep again this interval.
      this.#o.logger?.warn(
        `could not record the retention sweep at ${this.#stamp} (${causeOf(error)}); other sessions may sweep again before the interval ends. Check the locks directory is writable`,
      );
    }
  }
}

const skipped = <T>(reason: string, problem = false): SweepLeaseOutcome<T> => ({
  ran: false,
  reason,
  problem,
});

const causeOf = (error: unknown): string => {
  const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
  return cause instanceof Error ? cause.message : String(cause);
};
