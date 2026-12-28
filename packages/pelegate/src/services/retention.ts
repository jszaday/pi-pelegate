// The periodic retention sweep (design section 4.6): deletes old trace files when the root passes
// their sweeper, runs `Recovery.collectGarbage`, then the journal's dead-series removal when the root
// passes the process journal, every `mailbox.gcIntervalMs`, once soon after start so a short-lived
// session still cleans up, and reports issues to the owner. Single flight: a sweep still running skips
// the next tick.

import type { JournalSweeper } from "../ports/journal-sweep.ts";
import type { Notifier } from "../ports/runtime.ts";
import type { Lifecycle, Recovery } from "../ports/services.ts";
import type { TraceSweeper } from "../ports/trace-sweep.ts";
import type { CommonDeps } from "./shared/deps.ts";
import { isAbortError } from "./shared/abort.ts";
import { LifecycleGuard } from "./shared/lifecycle-guard.ts";
import { traced } from "./shared/trace.ts";

/** What the root must pass: CommonDeps, the `recovery` service and the `notifier`. */
export interface RetentionDeps extends CommonDeps {
  recovery: Pick<Recovery, "collectGarbage">;
  notifier: Notifier;
  /**
   * The process journal's dead-series removal (#256, docs/design-mailbox-journal.md section 5.5),
   * run after each garbage collection in every session: only the host that owns a series can prove
   * its writer dead, so it is not behind the store-wide lease that one session of any host takes.
   */
  journal?: Pick<JournalSweeper, "sweep">;
  /** The deletion of old trace files (docs/design-trace.md, section 3), also while recording is off. */
  traceFiles?: TraceSweeper;
}

export class RetentionLifecycle implements Lifecycle {
  readonly #d: RetentionDeps;
  #guard: LifecycleGuard | undefined;
  #running = false;
  /** The newest sweep, so a caller can wait for it (`whenIdle`). It never rejects. */
  #current: Promise<void> | undefined;
  /**
   * The issues reported by the last completed sweep, keyed by their message (which names the
   * mailbox and cause, so it is stable while the same mailbox stays broken). An issue alerts when
   * it is not in this set; the set is replaced by each sweep's issues, so one that clears and
   * recurs alerts again, and its size never exceeds what a sweep reports (each source of issues
   * is capped at `mailbox.issueLimit`). A failed sweep leaves it untouched.
   */
  #reported = new Set<string>();

  constructor(deps: RetentionDeps) {
    this.#d = deps;
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.#guard !== undefined && !this.#guard.disposed) return;
    if (signal?.aborted) return;
    const guard = new LifecycleGuard("retention", this.#d.clock, this.#d.logger);
    this.#guard = guard;
    guard.setInterval(() => this.#sweep(), this.#d.settings.mailbox.gcIntervalMs);
    guard.setTimeout(() => this.#sweep(), 0);
  }

  async stop(): Promise<void> {
    this.#guard?.dispose();
  }

  /** Resolves when the newest sweep has ended (at once when none ran). Nothing in production needs it; tests drive a real store, whose file calls the fake clock cannot flush. */
  async whenIdle(): Promise<void> {
    await this.#current;
  }

  #sweep(): Promise<void> {
    const guard = this.#guard;
    if (guard === undefined || guard.disposed || this.#running) return Promise.resolve();
    this.#running = true;
    this.#current = this.#run(guard);
    return this.#current;
  }

  async #run(guard: LifecycleGuard): Promise<void> {
    try {
      // First, so that a failing collection does not keep trace files past their age.
      const traceIssues = this.#sweepTraceFiles();
      const report = await traced(this.#d, "retention", "sweep", () =>
        this.#d.recovery.collectGarbage(guard.signal),
      );
      if (guard.disposed) return;
      const current = new Set([...report.issues, ...traceIssues]);
      for (const issue of await this.#sweepJournal(guard)) current.add(issue);
      if (guard.disposed) return;
      for (const issue of current)
        if (!this.#reported.has(issue)) this.#d.notifier.alert(issue, "warning");
      this.#reported = current;
    } catch (error) {
      if (isAbortError(error) || guard.disposed) return;
      this.#d.logger.warn("retention sweep failed; it is retried at the next interval", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.#running = false;
    }
  }

  /** At most one issue, with the same text while the cause stays, so that it alerts once. */
  #sweepTraceFiles(): string[] {
    try {
      if (!this.#d.traceFiles?.sweep().failed) return [];
    } catch {
      // Reported below: the rest of the pass does not depend on it.
    }
    return [
      "Some old trace files could not be deleted; they stay until a later sweep. Check the permissions of the trace directory under the data root, or run `pelegate trace clear`.",
    ];
  }

  /** The journal's issues, or one issue when the pass itself failed; an abort propagates. */
  async #sweepJournal(guard: LifecycleGuard): Promise<string[]> {
    const journal = this.#d.journal;
    if (journal === undefined) return [];
    try {
      const report = await traced(this.#d, "retention", "journal-sweep", () =>
        journal.sweep(guard.signal),
      );
      if (report.removedSeries + report.removedRecords > 0)
        this.#d.logger.info("journal sweep removed dead series", {
          removedSeries: report.removedSeries,
          removedRecords: report.removedRecords,
          keptLive: report.keptLive,
          keptUnverifiable: report.keptUnverifiable,
        });
      return report.issues;
    } catch (error) {
      if (isAbortError(error) || guard.disposed) throw error;
      return [
        `The journal sweep failed (${error instanceof Error ? error.message : String(error)}); dead journal series stay until the next sweep. Check the journal directory under the data root.`,
      ];
    }
  }
}
