// The reconcile scan's scheduler (docs/design-mailbox-journal.md section 5.6, slice 7 #278).
//
// Decisions:
// - The scan is the session's scoped scan, `MailboxStore.scan(scopeId)` with fresh state reads. Its
//   root listing is always forced: it bypasses the watch poll's root-listing cache
//   (`mailbox.rootRelistMaxMs`), so a mailbox that a writer with no journal hook made under a
//   timestamp the file system hides is found by the next scan, not after the cache plus a poll. A
//   forced listing also refreshes that cache, so the watch poll sees the mailbox on its next tick.
// - Triggers: `start`, `interval` (`journal.reconcileMs` after the last scan, whatever triggered
//   it, so no two scans are further apart than that), `reason` (every batch of the journal
//   follower that carries reconcile reasons) and `recovery` (a follower poll that completed after
//   one that failed part-way, a journal followed again after it went inactive, or this process's
//   journal writer leaving its failing state).
// - Coalescing: a trigger marks the scan pending and arms one zero-delay timer; every trigger that
//   fires before it runs joins the same scan, so a burst (a batch of several gaps arriving with
//   the interval timer and start) costs one scan. A trigger that fires during a scan, such as a
//   subscriber that polls the follower, asks for one more scan after it: the running scan's listing
//   may predate what that trigger reports.
// - The scheduler has no file-system calls of its own and drives no follower poll: it hears every
//   batch whoever polled. It lives in `services/` because it is timing policy over ports (clock,
//   follower, store); the consumers that act on a scan (#279, #280) are services that see it as the
//   `ReconcileScheduler` port.
// - With no subscriber a due scan is skipped: nothing would act on it, so a scheduler built before
//   its consumers costs no file-system calls.
// - Never throws into the follower or a timer: a failed scan is logged once per distinct cause and
//   the next trigger retries; each subscriber runs in its own catch.

import type { JournalBatch, JournalFollower, ReconcileReason } from "../ports/journal-follower.ts";
import type {
  ReconcileScan,
  ReconcileScheduler,
  ReconcileSubscriber,
  ReconcileTrigger,
} from "../ports/journal-reconcile.ts";
import type { Clock, Logger, TimerHandle, Unsubscribe } from "../ports/runtime.ts";
import type { MailboxStore } from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import { LifecycleGuard } from "./shared/lifecycle-guard.ts";

export interface ReconcileSchedulerDeps {
  clock: Clock;
  logger: Logger;
  settings: Settings;
  /** The store whose scoped scan is the reconcile scan. */
  store: Pick<MailboxStore, "scan">;
  /** The session's scope: only its mailboxes are scanned. */
  scopeId: string;
  /** The process's journal follower: its reconcile reasons and failures trigger scans. Absent: start and interval only. */
  follower?: JournalFollower;
  /** Whether this process's journal writer is failing (`JournalNotifier.stats().state`); leaving that state triggers a scan. */
  writerFailing?: () => boolean;
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function createReconcileScheduler(deps: ReconcileSchedulerDeps): ReconcileScheduler {
  return new Scheduler(deps);
}

class Scheduler implements ReconcileScheduler {
  readonly #deps: ReconcileSchedulerDeps;
  #guard: LifecycleGuard | undefined;
  #subscribers: ReconcileSubscriber[] = [];
  /** Triggers and reasons waiting for the next scan. */
  #triggers: ReconcileTrigger[] = [];
  #reasons: ReconcileReason[] = [];
  /** The zero-delay timer of the pending scan, while one is armed. */
  #soon: TimerHandle | undefined;
  /** The interval timer, re-armed after every scan. */
  #interval: TimerHandle | undefined;
  /** The last batch failed part-way, or the journal went inactive after having been followed. */
  #journalFailed = false;
  #everActive = false;
  #writerFailed = false;
  readonly #reported = new Set<string>();

  constructor(deps: ReconcileSchedulerDeps) {
    this.#deps = deps;
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.#guard || signal?.aborted) return;
    const { clock, logger, follower } = this.#deps;
    const guard = new LifecycleGuard("journal-reconcile", clock, logger);
    this.#guard = guard;
    this.#writerFailed = this.#isWriterFailing();
    if (follower) guard.own(follower.subscribe(guard.callback((b: JournalBatch) => this.#hear(b))));
    this.request("start");
  }

  async stop(): Promise<void> {
    const guard = this.#guard;
    this.#guard = undefined;
    this.#soon = undefined;
    this.#interval = undefined;
    this.#triggers = [];
    this.#reasons = [];
    guard?.dispose();
  }

  subscribe(subscriber: ReconcileSubscriber): Unsubscribe {
    this.#subscribers = [...this.#subscribers, subscriber];
    return () => {
      this.#subscribers = this.#subscribers.filter((s) => s !== subscriber);
    };
  }

  request(trigger: ReconcileTrigger, reasons: readonly ReconcileReason[] = []): void {
    const guard = this.#guard;
    if (!guard || guard.disposed) return;
    if (!this.#triggers.includes(trigger)) this.#triggers.push(trigger);
    this.#reasons.push(...reasons);
    if (this.#soon) return;
    this.#soon = guard.setTimeout(() => this.#run(), 0);
  }

  /** One follower batch: its reasons, and whether the journal recovered from a failure. */
  #hear(batch: JournalBatch): void {
    if (batch.reconcile.length > 0) this.request("reason", batch.reconcile);
    if (batch.active && batch.complete) {
      if (this.#journalFailed) this.request("recovery");
      this.#journalFailed = false;
      this.#everActive = true;
    } else if (batch.active || this.#everActive) {
      // Failed part-way, or no longer followed after it had been: what it missed is not announced.
      this.#journalFailed = true;
    }
    this.#checkWriter();
  }

  #isWriterFailing(): boolean {
    try {
      return this.#deps.writerFailing?.() === true;
    } catch {
      return false;
    }
  }

  #checkWriter(): void {
    const failing = this.#isWriterFailing();
    if (this.#writerFailed && !failing) this.request("recovery");
    this.#writerFailed = failing;
  }

  #run(): void {
    const guard = this.#guard;
    this.#soon = undefined;
    if (!guard || guard.disposed) return;
    // The writer may have recovered without a batch to tell: this scan covers it too.
    if (this.#writerFailed && !this.#isWriterFailing()) {
      this.#writerFailed = false;
      if (!this.#triggers.includes("recovery")) this.#triggers.push("recovery");
    }
    const triggers = this.#triggers;
    const reasons = this.#reasons;
    this.#triggers = [];
    this.#reasons = [];
    this.#interval?.cancel();
    this.#interval = guard.setTimeout(
      () => this.request("interval"),
      this.#deps.settings.journal.reconcileMs,
    );
    const subscribers = this.#subscribers;
    if (subscribers.length === 0) return;
    let found: ReturnType<MailboxStore["scan"]>;
    try {
      found = this.#deps.store.scan(this.#deps.scopeId);
    } catch (error) {
      this.#reportOnce(
        `journal reconcile: the scan failed (${errorText(error)}); the next trigger retries within journal.reconcileMs. Check that the mailbox directory is readable.`,
      );
      return;
    }
    const scan: ReconcileScan = Object.freeze({
      at: this.#deps.clock.now(),
      triggers: Object.freeze(triggers),
      reasons: Object.freeze(reasons),
      entries: Object.freeze(found.entries),
      issues: Object.freeze(found.issues),
    });
    // A trigger a subscriber causes (a follower poll it runs) arms the next scan: #soon is clear.
    for (const subscriber of subscribers) {
      try {
        subscriber(scan);
      } catch (error) {
        this.#reportOnce(
          `journal reconcile: a subscriber failed (${errorText(error)}); the other subscribers still received the scan.`,
        );
      }
    }
  }

  #reportOnce(message: string): void {
    if (this.#reported.has(message)) return;
    this.#reported.add(message);
    try {
      this.#deps.logger.warn(message);
    } catch {}
  }
}
