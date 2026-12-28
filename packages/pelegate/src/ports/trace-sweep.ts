// The deletion of old trace files as the retention sweep sees it (docs/design-trace.md, section 3,
// Limits). Implemented by store/trace-sweep.ts; the owner side hands it to the retention lifecycle.

export interface TraceSweeper {
  /**
   * One pass, also while recording is off, so that files recorded before still expire. Costs one stat
   * when there is no trace directory. Never throws for a file-system problem: `failed` counts it.
   */
  sweep(): { deleted: number; temporary: number; failed: number };
}
