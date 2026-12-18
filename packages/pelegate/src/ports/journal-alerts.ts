// The owner's journal alerts in `journal` mode (docs/design-mailbox-journal.md section 7.2, slice 7
// #281): what the services layer reads from outside it to decide whether a change no notice
// announced was made by a process that does not announce (an older pelegate build). Types only.

/**
 * The presence registry and the series locks, as the unannounced-writer alert reads them
 * (store/journal-attribution.ts). Every call is best effort and never throws.
 */
export interface MissAttribution {
  /**
   * Whether a writer that could have made a change since `since` explains a notice missing for it:
   * a presence record fresh at `since` (or later) whose writer is failing now, or one of this host
   * whose writer is proven dead by its series lock (#291). Reported drops are not read here: the
   * count is cumulative for a writer's life, and the follower already reports a rise in it as a
   * `drops` reason, which taints the interval.
   */
  writerFailedOrDied(since: number): boolean;
}
