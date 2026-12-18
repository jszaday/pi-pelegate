// The owner watcher's view of the journal shadow reader (docs/design-mailbox-journal.md section 13,
// slice 6): the watcher tells it which mailboxes its own walk found changed, the shadow compares
// that with the notices it reads from the journal and counts agreement. Nothing acts on a notice, so
// discovery is exactly what it was without a shadow. Types only.

/** Rename-to-notice gap histogram: `counts[i]` holds gaps up to `boundsUs[i]`, the last count those above every bound. */
export interface GapHistogram {
  /** Upper bounds in microseconds, ascending. */
  boundsUs: readonly number[];
  /** One count per bound, plus one for gaps above the last bound. */
  counts: readonly number[];
}

export interface ShadowStats {
  /** Walk changes that had a notice for the same mailbox within the grace window. */
  matched: number;
  /** Walk changes with no notice within the grace window that no dropped notice or gap explains: a writer that does not announce (an older build). */
  unannounced: number;
  /** Walk changes with no notice within the grace window while a writer's fresh registry record reported drops (a live writer, or one that closed within `journal.registryStaleMs` of a drop) or the reader saw a gap, so the miss is not blamed on an older build. */
  unattributed: number;
  /** Notices for mailboxes the walk reported no change for within the grace window (idempotent, harmless). */
  noticeOnly: number;
  /** Gaps the reader reported (corrupt bytes, a torn tail given up on, a missing segment, an epoch change). */
  gaps: number;
  /** Torn tails that completed on a later pass, so were not a gap. */
  tornCompleted: number;
  /** Series read so far, those found at the baseline included. */
  seriesSeen: number;
  /** Series first seen after the baseline, read from byte 0. */
  seriesCreated: number;
  /** Series whose directory disappeared while read. */
  seriesRemoved: number;
  /** Walk changes still waiting for a notice or the end of their grace window. */
  pending: number;
  gapHistogram: GapHistogram;
}

export interface JournalShadow {
  /** The mailboxes (32-hex directory names) the owner's walk just found changed. Never throws. */
  observe(changedMailboxes: readonly string[]): void;
  /** Reads new notices and settles the comparisons whose grace window ended. Never throws. */
  poll(): void;
  stats(): ShadowStats;
  /** One last poll, the stats file and one summary log line; later calls do nothing. */
  close(): void;
}
