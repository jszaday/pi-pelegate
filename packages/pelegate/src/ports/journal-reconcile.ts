// The reconcile scan and its scheduler (docs/design-mailbox-journal.md section 5.6, slice 7 #278):
// the safety net that makes the journal a hint and not the source of truth. The scan is the
// session's scoped scan (`MailboxStore.scan`), which lists the mailbox root afresh. The scheduler
// runs it at start, after the follower's baseline, every `journal.reconcileMs`, right after any
// reconcile reason the journal follower reports, and when the journal may have missed changes (a follower poll that completes
// after a failed one, the journal followed again after going inactive, or this process's writer
// having dropped notices since the last scan), coalescing triggers that fire together into one scan, and hands
// every subscriber the same result. Types only.

import type { ReconcileReason } from "./journal-follower.ts";
import type { Lifecycle } from "./services.ts";
import type { Unsubscribe } from "./runtime.ts";
import type { MailboxEntry, MailboxIssue } from "./store.ts";

/**
 * Why a reconcile scan ran.
 * - `start`: the scheduler started (session start).
 * - `baseline`: the follower's first active batch recorded the end of series that already existed
 *   (section 7.1: record every series' end, then scan, then tail). Ordering contract: a scan always
 *   runs after that baseline, so a record announced between the start scan and the baseline is not
 *   left to the next interval.
 * - `interval`: `journal.reconcileMs` passed since the last scan.
 * - `reason`: the follower reported a reconcile reason (a gap, an epoch change, a vanished series,
 *   a live writer reporting drops, a notice that names no mailbox).
 * - `recovery`: the journal may have missed changes: a follower poll completed after one that
 *   failed part-way, the journal is followed after a poll that found it inactive (its first
 *   appearance included), or this process's journal writer dropped notices since the last scan (a
 *   full queue, or while failing).
 */
export type ReconcileTrigger = "start" | "baseline" | "interval" | "reason" | "recovery";

/**
 * One reconcile scan. Every subscriber receives the same object; it must not be modified, then or
 * later: a subscriber may keep references to `entries` and their states (the status tracker takes
 * them as its full read, #365), so neither the scheduler nor any subscriber may change them.
 */
export interface ReconcileScan {
  /** The scheduler's clock when the scan ran. */
  readonly at: number;
  /** The distinct triggers coalesced into this scan, in the order they first fired. */
  readonly triggers: readonly ReconcileTrigger[];
  /** The follower's reasons that asked for it (trigger `reason`), in the order they were reported. */
  readonly reasons: readonly ReconcileReason[];
  /** What the scoped scan found: every mailbox of the session's scope with a readable state. */
  readonly entries: readonly MailboxEntry[];
  readonly issues: readonly MailboxIssue[];
}

/** Receives every scan run after it subscribed. It may throw; that affects no other subscriber. */
export type ReconcileSubscriber = (scan: ReconcileScan) => void;

export interface ReconcileScheduler extends Lifecycle {
  /**
   * Adds a subscriber; returns its unsubscribe. Subscribe before `start()`: with no subscriber a
   * due scan is skipped and the triggers it would have carried are consumed.
   */
  subscribe(subscriber: ReconcileSubscriber): Unsubscribe;
  /**
   * Asks for a scan right after the current turn, coalesced with every other request until it
   * runs. For a consumer that knows the journal missed something; the scheduler's own triggers
   * need no call. Does nothing before `start` or after `stop`.
   */
  request(trigger: ReconcileTrigger, reasons?: readonly ReconcileReason[]): void;
}
