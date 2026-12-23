// CoalescingNotifier: a Notifier decorator that merges the owner notices arriving within
// `mailbox.noticeCoalesceMs` into one injected message (amendment R7, FM-09), so several children
// settling together cost the owner one turn, not several.
//
// Decisions:
// - The window is fixed, opened by the first notice, so a steady stream cannot delay delivery
//   past one window. 0 disables coalescing: every notice passes straight through, and a throw
//   from the wrapped notifier reaches the caller as before.
// - The window ends early when nothing can join (#387): a queued notice hands its sender's turn back
//   (`HANDS_BACK`: a result, a question or a held call, after which that agent normally waits for
//   the owner), and no other agent of this owner has an open assignment (`openSenders`, held in
//   memory by the owner watcher, no store read). An `ownerMessage` alone still waits: its sender is
//   working and its result may follow. A note the same child sends after its question can cost a
//   second turn; that takes a model that ignores await_owner's "call it alone, then end the turn".
//   Attention and peer notices alone wait too, since nothing here
//   knows what could follow them. Unknown means wait.
// - That decision is taken on a zero-delay timer, never inside `deliver`: everything the current
//   turn delivers (one watcher pass, which has no awaits) is in the queue and in the watcher's view
//   by then, and the wrapped notifier is not re-entered from a caller. It never shortens a retry.
// - The merged message wakes an idle owner when any merged notice wakes (absent `wake` means
//   true; results and asks always wake, FM-32). Its kind is the most urgent of the merged kinds,
//   and each notice keeps its own sender envelope inside the merged content.
// - `alert` is not part of the conversation and passes straight through, immediately.
// - A throw from the wrapped notifier at flush keeps the notices queued and retries after
//   `mailbox.deliveryRetryMs`, up to `mailbox.deliveryMaxAttempts` timed retries; then the owner is
//   alerted, and the next `deliver` or `stop` tries again.
// - Delivery receipts: `deliver(notice, onDelivered)` keeps each notice's receipt with it and calls
//   them all, in arrival order, only when the merged message's inner delivery gave its own receipt
//   (pi accepted it). So the owner watcher, which marks a record processed on receipt, leaves the
//   records of a notice still in the buffer (window, retry queue) unprocessed, and a crash or
//   shutdown that drops the buffer has them delivered again after a restart (at-least-once).
//   A rejection the inner notifier reports after it accepted the call (`onFailed`) is forwarded to
//   every merged notice's `onFailed`, once, so the watcher can redeliver each record.
// - `stop` flushes what is queued into the wrapped notifier, then ends the timers; stop it BEFORE
//   disposing the PiNotifier (root order: services and this notifier stop, then PiNotifier.dispose).
//   After `stop`, notices pass straight
//   through until `start` runs again.

import type { Clock, Logger, Notifier, NoticeKind, OwnerNotice } from "../ports/runtime.ts";
import type { Lifecycle } from "../ports/services.ts";
import type { Settings } from "../settings/schema.ts";
import { LifecycleGuard } from "./shared/lifecycle-guard.ts";

/** Most urgent first. */
const URGENCY: readonly NoticeKind[] = [
  "ask",
  "approval",
  "result",
  "ownerMessage",
  "peerMessage",
  "attention",
];

/** Notices after which their sender normally waits for the owner, so no other of its own follows. */
const HANDS_BACK: ReadonlySet<NoticeKind> = new Set<NoticeKind>(["ask", "approval", "result"]);

export interface CoalescingNotifierDeps {
  /** The notifier that really delivers (the pi adapter). */
  inner: Notifier;
  clock: Clock;
  logger: Logger;
  /** Read on every call, so a refreshed settings snapshot takes effect. */
  settings: () => Pick<Settings, "mailbox">;
  /**
   * The labels (`OwnerNotice.from`) of this owner's agents with an open assignment, from memory;
   * undefined when that is not known. Absent: never known, so every notice waits the window.
   */
  openSenders?: () => ReadonlySet<string> | undefined;
}

interface Queued {
  notice: OwnerNotice;
  onDelivered?: () => void;
  onFailed?: (error: unknown) => void;
}

/** Merges notices in arrival order into one. A single notice is returned unchanged. */
export function mergeNotices(notices: readonly OwnerNotice[]): OwnerNotice {
  if (notices.length === 1) return notices[0]!;
  const kind = URGENCY.find((k) => notices.some((n) => n.kind === k)) ?? notices[0]!.kind;
  const senders = new Set(notices.map((n) => n.from));
  const from = senders.size === 1 ? [...senders][0] : undefined;
  return {
    kind,
    ...(from !== undefined ? { from } : {}),
    wake: notices.some((n) => n.wake !== false),
    content: notices.map((n) => n.content).join("\n\n"),
    details: {
      count: notices.length,
      merged: notices.map((n) => ({
        kind: n.kind,
        ...(n.from !== undefined ? { from: n.from } : {}),
        ...(n.details ? { details: n.details } : {}),
      })),
    },
  };
}

export class CoalescingNotifier implements Notifier, Lifecycle {
  readonly #deps: CoalescingNotifierDeps;
  #guard: LifecycleGuard;
  #pending: Queued[] = [];
  /** The window, or the retry after a failed flush. */
  #timer?: { cancel(): void };
  /** The check at the end of this turn whether the window can end now. */
  #check?: { cancel(): void };
  #attempts = 0;

  constructor(deps: CoalescingNotifierDeps) {
    this.#deps = deps;
    this.#guard = this.#newGuard();
  }

  async start(): Promise<void> {
    if (this.#guard.disposed) this.#guard = this.#newGuard();
  }

  async stop(): Promise<void> {
    if (this.#guard.disposed) return;
    this.#timer?.cancel();
    this.#timer = undefined;
    this.#check?.cancel();
    this.#check = undefined;
    this.#guard.dispose(); // before the flush, so a notice that its receipt queues is sent at once
    try {
      this.#flush();
    } catch (error) {
      // Dropped, not kept: a stopped notifier holds nothing, so pending() is 0 and no settle waits.
      const text = `pelegate could not deliver ${this.#pending.length} queued owner notice(s) while shutting down: ${errorText(error)} Their records stay unprocessed and are delivered when pi restarts; meanwhile list_agents shows each agent's last state and read_evidence reads its results.`;
      this.#pending = [];
      this.#attempts = 0;
      this.#deps.logger.error(text);
      this.#deps.inner.alert(text, "error");
    }
  }

  /**
   * Waking notices accepted but not yet handed to the wrapped notifier (waiting for the window, or
   * for a retry after it threw). The owner watcher marks a record processed only on the receipt
   * this notifier passes on once the wrapped notifier (pi) accepted the merged message, so a record
   * whose notice is still counted here is not yet marked; a delegating child defers its settle
   * while this is non-zero, because the notice's turn brings the next
   * settle. A notice with `wake: false` starts no turn, so it is not counted: deferring on it would
   * park the settle for good.
   */
  pending(): number {
    return this.#pending.filter((q) => q.notice.wake !== false).length;
  }

  deliver(
    notice: OwnerNotice,
    onDelivered?: () => void,
    onFailed?: (error: unknown) => void,
  ): void {
    const window = this.#deps.settings().mailbox.noticeCoalesceMs;
    if (window === 0 || this.#guard.disposed) {
      // Order is kept: what is queued goes first, and a throw reaches the caller.
      this.#timer?.cancel();
      this.#timer = undefined;
      this.#pending.push({
        notice,
        ...(onDelivered ? { onDelivered } : {}),
        ...(onFailed ? { onFailed } : {}),
      });
      try {
        this.#flush();
      } catch (error) {
        // The caller owns the retry of this notice; only earlier queued ones stay.
        this.#pending.pop();
        throw error;
      }
      return;
    }
    this.#pending.push({
      notice,
      ...(onDelivered ? { onDelivered } : {}),
      ...(onFailed ? { onFailed } : {}),
    });
    this.#timer ??= this.#guard.setTimeout(() => {
      this.#timer = undefined;
      this.#flushTimed();
    }, window);
    if (HANDS_BACK.has(notice.kind))
      this.#check ??= this.#guard.setTimeout(() => {
        this.#check = undefined;
        // After a failed flush the timer is the retry's: a new notice must not hurry it.
        if (this.#attempts > 0 || !this.#nothingCanJoin()) return;
        this.#timer?.cancel();
        this.#timer = undefined;
        this.#flushTimed();
      }, 0);
  }

  /** True when every agent that could still send has a notice queued that hands its turn back. */
  #nothingCanJoin(): boolean {
    const waiting = new Set<string | undefined>();
    for (const { notice } of this.#pending)
      if (HANDS_BACK.has(notice.kind)) waiting.add(notice.from);
    if (waiting.size === 0) return false;
    const open = this.#deps.openSenders?.();
    return open !== undefined && [...open].every((label) => waiting.has(label));
  }

  alert(text: string, level: "info" | "warning" | "error"): void {
    this.#deps.inner.alert(text, level);
  }

  /** Throws when the wrapped notifier does; the notices stay queued. */
  #flush(): void {
    if (this.#pending.length === 0) return;
    // Taken before the call: a receipt may fire inside `inner.deliver` and re-enter `deliver`.
    const queued = this.#pending;
    this.#pending = [];
    const merged = mergeNotices(queued.map((q) => q.notice));
    // Exactly one of receipt and failure is forwarded, once.
    let settled = false;
    const forward = (what: string, call: (q: Queued) => void) => {
      if (settled) return;
      settled = true;
      for (const q of queued) {
        try {
          call(q);
        } catch (error) {
          this.#deps.logger.error(`coalescing notifier: a delivery ${what} handler threw`, {
            error: errorText(error),
          });
        }
      }
    };
    try {
      this.#deps.inner.deliver(
        merged,
        () => forward("receipt", (q) => q.onDelivered?.()),
        (error) => forward("failure", (q) => q.onFailed?.(error)),
      );
    } catch (error) {
      this.#pending = [...queued, ...this.#pending];
      throw error;
    }
    this.#attempts = 0;
  }

  #flushTimed(): void {
    try {
      this.#flush();
    } catch (error) {
      const { deliveryMaxAttempts, deliveryRetryMs } = this.#deps.settings().mailbox;
      this.#attempts += 1;
      this.#deps.logger.warn("coalescing notifier: delivery failed", {
        attempts: this.#attempts,
        queued: this.#pending.length,
        error: errorText(error),
      });
      if (this.#attempts < deliveryMaxAttempts) {
        this.#timer = this.#guard.setTimeout(() => {
          this.#timer = undefined;
          this.#flushTimed();
        }, deliveryRetryMs);
      } else if (this.#attempts === deliveryMaxAttempts) {
        this.#deps.inner.alert(
          `pelegate could not deliver ${this.#pending.length} owner notice(s) after ${this.#attempts} tries: ${errorText(error)} They are held in memory and tried again with the next notice; their records stay unprocessed, so they are delivered again if pi restarts first. Run list_agents and read_evidence to see what the agents reported meanwhile.`,
          "error",
        );
      }
    }
  }

  #newGuard(): LifecycleGuard {
    return new LifecycleGuard("coalescing-notifier", this.#deps.clock, this.#deps.logger);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
