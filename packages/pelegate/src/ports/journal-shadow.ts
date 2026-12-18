// The owner watcher's view of the journal shadow reader (docs/design-mailbox-journal.md section 13,
// slice 6): the watcher tells it what its own walk found changed in which mailbox, the shadow
// compares that with the notices it reads from the journal and counts agreement. A walk change is
// one class of change (ContentChange) in one mailbox, and only a notice whose kind could have made
// it explains it (#289). Nothing acts on a notice, so discovery is exactly what it was without a
// shadow. Types only.

import type { ContentChange } from "./store.ts";

/** What the owner's walk found changed in one mailbox. */
export interface ObservedChange {
  /** The 32-hex mailbox directory name. */
  readonly mailbox: string;
  /** The classes of change seen; empty means nothing changed, and is ignored. */
  readonly changes: readonly ContentChange[];
}

/** Rename-to-notice gap histogram: `counts[i]` holds gaps up to `boundsUs[i]`, the last count those above every bound. */
export interface GapHistogram {
  /** Upper bounds in microseconds, ascending. */
  boundsUs: readonly number[];
  /** One count per bound, plus one for gaps above the last bound. */
  counts: readonly number[];
}

export interface ShadowStats {
  /** Walk changes that had a notice of the same mailbox within the grace window, of a kind that explains the change. */
  matched: number;
  /** Walk changes with no notice within the grace window that no dropped notice or gap explains: a writer that does not announce (an older build). */
  unannounced: number;
  /** Walk changes with no notice within the grace window while a writer's fresh registry record reported drops (a live writer, or one that closed within `journal.registryStaleMs` of a drop) or the reader saw a gap, so the miss is not blamed on an older build. */
  unattributed: number;
  /** Notices no walk change claimed within the grace window and that trail no change of their mailbox, counted once per mailbox and notice kind (idempotent, harmless). */
  noticeOnly: number;
  /** Gaps the reader reported (corrupt bytes, a torn tail given up on, a missing segment, an epoch change). */
  gaps: number;
  /** Torn tails that completed on a later pass, so were not a gap. */
  tornCompleted: number;
  /** Series read so far, those found at the baseline included. */
  seriesSeen: number;
  /** Series read from byte 0: first seen after the baseline, or found at it but whose recorded end could not be read. */
  seriesCreated: number;
  /** Series whose directory disappeared while read. */
  seriesRemoved: number;
  /** Walk changes still waiting for a notice or the end of their grace window. */
  pending: number;
  gapHistogram: GapHistogram;
}

export interface JournalShadow {
  /** What the owner's walk just found changed, by mailbox. Never throws. */
  observe(changed: readonly ObservedChange[]): void;
  /** Reads new notices and settles the comparisons whose grace window ended. Never throws. */
  poll(): void;
  stats(): ShadowStats;
  /** One last poll, the stats file and one summary log line; later calls do nothing. */
  close(): void;
}
