// The journal's dead-series removal as the retention sweep sees it (docs/design-mailbox-journal.md
// section 5.5; #256). Implemented by store/journal-sweep.ts and handed to the retention lifecycle
// through the process journal.

/** What one journal sweep did. Counts are of this pass only. */
export interface JournalSweepReport {
  /** Series removed: their segment directories, then their registry records. */
  removedSeries: number;
  /** Registry records removed with no series directory left (a crash part-way, or a series never written). */
  removedRecords: number;
  /** Series locks of this host left behind with no series and a holder proven dead. */
  removedLocks: number;
  /** Abandoned temporary files of the atomic writes (registry records, stats files, the marker). */
  removedTemporaries: number;
  /** Empty host and epoch directories. */
  removedDirectories: number;
  /** Series of this host that were old enough but whose lock is held by a live process: their writer, or another session's sweep of the same series at that moment. */
  keptLive: number;
  /** Series that were old enough but whose writer could not be proven gone; the pass raises one issue for all of them. */
  keptUnverifiable: number;
  /** Problems the owner should look at; stable text per cause, so the lifecycle alerts once. */
  issues: string[];
}

export interface JournalSweeper {
  /** One pass. Never throws for a file-system problem (that is an issue); rejects only on abort. */
  sweep(signal?: AbortSignal): Promise<JournalSweepReport>;
}
