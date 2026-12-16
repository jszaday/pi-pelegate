// The periodic retention sweep (design section 4.6): runs `Recovery.collectGarbage` every
// `mailbox.gcIntervalMs`, once soon after start so a short-lived session still cleans up, and
// reports issues to the owner. Single flight: a sweep still running skips the next tick.

import type { Notifier } from "../ports/runtime.ts";
import type { Lifecycle, Recovery } from "../ports/services.ts";
import type { CommonDeps } from "./shared/deps.ts";
import { isAbortError } from "./shared/abort.ts";
import { LifecycleGuard } from "./shared/lifecycle-guard.ts";
import { traced } from "./shared/trace.ts";

/** What the root must pass: CommonDeps, the `recovery` service and the `notifier`. */
export interface RetentionDeps extends CommonDeps {
  recovery: Pick<Recovery, "collectGarbage">;
  notifier: Notifier;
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
      const report = await traced(this.#d, "retention", "sweep", () =>
        this.#d.recovery.collectGarbage(guard.signal),
      );
      if (guard.disposed) return;
      const current = new Set(report.issues);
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
}
