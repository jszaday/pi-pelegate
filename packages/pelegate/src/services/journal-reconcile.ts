// The reconcile scan's scheduler (docs/design-mailbox-journal.md section 5.6, slice 7 #278).
//
// Decisions:
// - The scan is the session's scoped scan, `MailboxStore.scan(scopeId)` with fresh state reads. It
//   lists the mailbox root afresh every time, so a mailbox that a writer with no journal hook made
//   under a timestamp the file system hides is found by the next scan.
// - Triggers: `start`, `baseline` (the follower's first active batch recorded the ends of series
//   that already existed, section 7.1: a session records every series' end, then scans, then
//   tails, so a scan must follow that baseline or a record announced between the start scan and
//   the baseline waits for the next interval), `interval` (`journal.reconcileMs` after the last
//   scan, whatever triggered it, so no two scans are further apart than that), `reason` (every
//   batch of the journal follower that carries reconcile reasons) and `recovery` (a follower poll
//   that completed after one that failed part-way, a journal followed after an inactive poll, or
//   this process's journal writer having dropped notices since the last scan, from a full queue or
//   while failing).
// - A journal followed for the first time after an inactive poll counts as a recovery too (#395). An
//   inactive batch does not say why: no journal yet, or a marker that is corrupt, not ready or of
//   another major. After the first, the new journal is read from byte 0 and announces every
//   write by itself; after the others, what went to an earlier epoch or was not announced meanwhile
//   is never read. One scan on becoming active covers both, and lets the owner watcher trust its
//   view again, which it does not after an inactive batch.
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
  follower?: Pick<JournalFollower, "subscribe">;
  /**
   * Notices this process's journal writer dropped so far (`JournalNotifier.stats().dropped`): a
   * count above the one read at the last scan triggers a scan, read at each batch and before each
   * scan. It covers a full queue while the writer stays open as well as a failing writer, and it
   * fires at most once per follower poll. Assumed cumulative and never decreasing: a count that
   * fell would hide later drops until it rose past the count read at the last scan.
   */
  writerDropped?: () => number;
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
  /** The last batch failed part-way, or was of a journal that is not followed. */
  #journalFailed = false;
  /** The follower delivered its first active batch: the baseline is behind us. */
  #baselineSeen = false;
  /** `writerDropped()` as read when the last scan ran (or at start). */
  #droppedAtScan = 0;
  readonly #reported = new Set<string>();

  constructor(deps: ReconcileSchedulerDeps) {
    this.#deps = deps;
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.#guard || signal?.aborted) return;
    const { clock, logger, follower } = this.#deps;
    const guard = new LifecycleGuard("journal-reconcile", clock, logger);
    this.#guard = guard;
    this.#droppedAtScan = this.#writerDropped();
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
    if (batch.active && !this.#baselineSeen) {
      this.#baselineSeen = true;
      // Series found but not read from byte 0 were resumed at their recorded end (the follower's
      // baseline): what they announced before it is never delivered, so a scan must follow it.
      if (batch.series.found > batch.series.created) this.request("baseline");
    }
    if (batch.active && batch.complete) {
      if (this.#journalFailed) this.request("recovery");
      this.#journalFailed = false;
    } else this.#journalFailed = true; // What it missed may never be announced.
    this.#checkWriter();
  }

  #writerDropped(): number {
    try {
      const dropped = this.#deps.writerDropped?.() ?? 0;
      return Number.isFinite(dropped) ? dropped : 0;
    } catch {
      return 0;
    }
  }

  #checkWriter(): void {
    if (this.#writerDropped() > this.#droppedAtScan) this.request("recovery");
  }

  #run(): void {
    const guard = this.#guard;
    this.#soon = undefined;
    if (!guard || guard.disposed) return;
    // Drops with no batch to tell of them: this scan covers them too. Read before the scan lists,
    // so a drop counted here is of a write the listing already sees.
    const dropped = this.#writerDropped();
    if (dropped > this.#droppedAtScan && !this.#triggers.includes("recovery"))
      this.#triggers.push("recovery");
    this.#droppedAtScan = dropped;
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
