// CoalescingNotifier: a Notifier decorator that merges the owner notices arriving within
// `mailbox.noticeCoalesceMs` into one injected message (amendment R7, FM-09), so several children
// settling together cost the owner one turn, not several.
//
// Decisions:
// - The window is fixed, opened by the first notice, so a steady stream cannot delay delivery
//   past one window. 0 disables coalescing: every notice passes straight through, and a throw
//   from the wrapped notifier reaches the caller as before.
// - The merged message wakes an idle owner when any merged notice wakes (absent `wake` means
//   true; results and asks always wake, FM-32). Its kind is the most urgent of the merged kinds,
//   and each notice keeps its own sender envelope inside the merged content.
// - `alert` is not part of the conversation and passes straight through, immediately.
// - A throw from the wrapped notifier at flush keeps the notices queued and retries after
//   `mailbox.deliveryRetryMs`, up to `mailbox.deliveryMaxAttempts` timed retries; then the owner is
//   alerted, and the next `deliver` or `stop` tries again. Because `deliver` returns before the
//   flush, the owner watcher marks a record processed while its notice is still in memory; a
//   crash inside one window loses it (TODO(notice-receipt): P2; it also covers a retry-exhausted queue and the PiNotifier dialog hold, which can last dialogDeferMaxMs; closing this needs a delivery
//   receipt in the Notifier port).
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
  "result",
  "ownerMessage",
  "peerMessage",
  "attention",
];

export interface CoalescingNotifierDeps {
  /** The notifier that really delivers (the pi adapter). */
  inner: Notifier;
  clock: Clock;
  logger: Logger;
  /** Read on every call, so a refreshed settings snapshot takes effect. */
  settings: () => Pick<Settings, "mailbox">;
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
  #pending: OwnerNotice[] = [];
  #timer?: { cancel(): void };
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
    try {
      this.#flush();
    } catch (error) {
      // Dropped, not kept: a stopped notifier holds nothing, so pending() is 0 and no settle waits.
      const text = `pelegate could not deliver ${this.#pending.length} queued owner notice(s) while shutting down: ${errorText(error)} They are lost when pi exits; list_agents shows each agent's last state and read_evidence reads its results.`;
      this.#pending = [];
      this.#attempts = 0;
      this.#deps.logger.error(text);
      this.#deps.inner.alert(text, "error");
    }
    this.#guard.dispose();
  }

  /**
   * Waking notices accepted but not yet handed to the wrapped notifier (waiting for the window, or
   * for a retry after it threw). The owner watcher marks a record processed as soon as this
   * notifier accepts it, so "processed" alone does not mean the session has seen it; a delegating
   * child defers its settle while this is non-zero, because the notice's turn brings the next
   * settle. A notice with `wake: false` starts no turn, so it is not counted: deferring on it would
   * park the settle for good.
   */
  pending(): number {
    return this.#pending.filter((n) => n.wake !== false).length;
  }

  deliver(notice: OwnerNotice): void {
    const window = this.#deps.settings().mailbox.noticeCoalesceMs;
    if (window === 0 || this.#guard.disposed) {
      // Order is kept: what is queued goes first, and a throw reaches the caller.
      this.#timer?.cancel();
      this.#timer = undefined;
      this.#pending.push(notice);
      try {
        this.#flush();
      } catch (error) {
        // The caller owns the retry of this notice; only earlier queued ones stay.
        this.#pending.pop();
        throw error;
      }
      return;
    }
    this.#pending.push(notice);
    this.#timer ??= this.#guard.setTimeout(() => {
      this.#timer = undefined;
      this.#flushTimed();
    }, window);
  }

  alert(text: string, level: "info" | "warning" | "error"): void {
    this.#deps.inner.alert(text, level);
  }

  /** Throws when the wrapped notifier does; the notices stay queued. */
  #flush(): void {
    if (this.#pending.length === 0) return;
    const merged = mergeNotices(this.#pending);
    this.#deps.inner.deliver(merged);
    this.#pending = [];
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
          `pelegate could not deliver ${this.#pending.length} owner notice(s) after ${this.#attempts} tries: ${errorText(error)} They are held in memory only: they are tried again with the next notice and are lost if pi restarts first, so run list_agents and read_evidence to see what the agents reported.`,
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
