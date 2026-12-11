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

  async #sweep(): Promise<void> {
    const guard = this.#guard;
    if (guard === undefined || guard.disposed || this.#running) return;
    this.#running = true;
    try {
      const report = await traced(this.#d, "retention", "sweep", () =>
        this.#d.recovery.collectGarbage(guard.signal),
      );
      if (guard.disposed) return;
      for (const issue of report.issues) this.#d.notifier.alert(issue, "warning");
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
