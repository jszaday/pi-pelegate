// The journal's own lock names and the adapter that lets journal/migration.ts claim one. The lock
// is the store's fair, non-waiting process lock with the journal owner shape (runId, hostId).
import { join } from "node:path";
import type { MigrationClaim, MigrationLock } from "../journal/migration.ts";
import {
  ProcessLockHeldByOtherHostError,
  ProcessLockUnverifiableError,
  readJournalLockStatus,
  tryClaimProcessLockFair,
} from "./lock.ts";

const MIGRATION_LOCK_NAME = "journal-migration"; // pelegate-protocol: the migration lock's directory name under the locks directory; no other lock name matches it

const SERIES_LOCK_PREFIX = "journal-series-"; // pelegate-protocol: series lock directories under the locks directory; no other lock name starts with it

/** The series lock of one series: `<locksDir>/journal-series-<host>-<series>`. */
export function journalSeriesLockPath(locksDir: string, hostId: string, series: string): string {
  return join(locksDir, `${SERIES_LOCK_PREFIX}${hostId}-${series}`);
}

/**
 * The series a lock directory name may belong to under `hostId`, or undefined. Host identifiers may
 * contain `-`, so a name alone does not settle the host: the caller must compare the lock record's.
 */
export function seriesOfLockName(name: string, hostId: string): string | undefined {
  const prefix = `${SERIES_LOCK_PREFIX}${hostId}-`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
}

/** Lock directories live directly under `locksDir`, which the caller owns and resolves. */
export function journalMigrationLockPath(locksDir: string): string {
  return join(locksDir, MIGRATION_LOCK_NAME);
}

export interface MigrationLockOptions {
  locksDir: string;
  hostId: string;
  /** Expires stale queue tickets; the caller passes `lock.assignmentWaitMs`. */
  ticketWaitMs: number;
}

const LOCK_LABEL = "journal migration lock";

/** The migration's lock port over `store/lock.ts`: same-host proof only, never a wait. */
export function createMigrationLock(options: MigrationLockOptions): MigrationLock {
  const path = journalMigrationLockPath(options.locksDir);
  return {
    tryClaim(runId): MigrationClaim {
      try {
        const release = tryClaimProcessLockFair(
          path,
          {
            name: LOCK_LABEL,
            occupiedMessage: "The journal migration is in progress",
            owner: { runId, hostId: options.hostId },
          },
          options.ticketWaitMs,
        );
        return release ? { kind: "claimed", release } : { kind: "busy" };
      } catch (error) {
        if (error instanceof ProcessLockHeldByOtherHostError)
          return {
            kind: "held-other-host",
            hostId: error.holder.hostId,
            runId: error.holder.runId,
          };
        if (error instanceof ProcessLockUnverifiableError)
          return {
            kind: "unverifiable",
            cause: error.cause instanceof Error ? error.cause.message : error.message,
          };
        throw error;
      }
    },
    readOwnerRun(): string | undefined {
      return readJournalLockStatus(path, options.hostId, LOCK_LABEL)?.runId;
    },
  };
}
