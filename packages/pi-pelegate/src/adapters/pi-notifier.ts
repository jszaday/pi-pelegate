// The Notifier port over pi: owner notices become custom messages in the owner's own session.
//
// - `pi.sendMessage` with customType `pelegate-<kind>`. `triggerTurn` is the notice's `wake`
//   (absent means true), so a result wakes an idle owner (FM-32, amendment F3).
// - While the session is streaming, `deliverAs` is always set (F3); pi then queues the message
//   for the running turn instead of dropping it. The adapter learns whether the session streams
//   from the latest ExtensionContext, which it captures from pi's own events; before the first
//   event it assumes streaming, which is harmless when idle.
// - FM-35: while a pi dialog is open (`ui_prompt_start` until `ui_prompt_end`) notices are held
//   back, so a notice never answers or hides a pending question. They are sent in order when the
//   last dialog closes, or after `mailbox.dialogDeferMaxMs` in case the closing event was lost.
// - `alert` is `ctx.ui.notify`, not part of the conversation; without a captured context it goes
//   to the log.
//
// Decision: `attach()` registers the event handlers and the root calls it once in `session_start`
// and, in its own `session_shutdown` handling, stops the services and the CoalescingNotifier FIRST
// (their flush needs this notifier) and only then calls the returned function (or `dispose`).
// The adapter deliberately does not dispose itself on pi's `session_shutdown`: that would run
// before the coalescer's flush and lose buffered notices already marked processed.
// Delivery receipt: `deliver(notice, onDelivered, onFailed)` calls `onDelivered` only once the
// message is in the owner's session, so for a held notice that is after the dialog closed. A waking
// notice sent while the session streams goes into pi's in-memory steering or follow-up queue, which
// Escape empties (`clearQueue`), so its receipt waits for pi's `message_end` for that message
// (matched by its `details` object, which pi passes through unchanged); pi persists the message to
// the session there. One still unconfirmed when pi emits `agent_settled` was dropped (the run is
// over and its queue was consumed or cleared): it gets `onFailed`, so the caller retries. Every
// other send gets its receipt as soon as pi accepted it (`sendMessage` returned, or its promise
// resolved): an idle send starts a run with it, and a non-waking send while streaming goes to a
// list pi always flushes into the session when the turn or run ends, abort included. A rejection that comes after `deliver` returned (a promise that
// rejects, or a held notice pi rejects on release) calls `onFailed` instead, exactly once, so the
// caller can retry; a synchronous rejection of a direct send is thrown from `deliver` as before. A
// notice still held when `dispose` runs gets neither: the owner watcher then leaves its record
// unprocessed and it is delivered again after a restart (at-least-once). `dispose` still sends what it holds, best effort, because pi may keep it, but
// pi is shutting down so that send cannot be trusted and counts as no receipt.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
  Clock,
  Logger,
  Notifier,
  OwnerNotice,
  TimerHandle,
  Unsubscribe,
} from "@jszaday/pelegate/ports/runtime";
import type { Settings } from "@jszaday/pelegate/settings/schema";
import { wakePiBg } from "./pi-bg-wake.ts";
import type { PiEventEmitter } from "./pi-bg-tasks.ts";

/** The part of pi's ExtensionAPI this adapter uses. */
export type PiNotifierHost = Pick<ExtensionAPI, "sendMessage" | "on"> & {
  /** pi's event bus; present on a real pi, used to wake a waiting pi-bg task. */
  events?: PiEventEmitter;
};

export interface PiNotifierDeps {
  pi: PiNotifierHost;
  clock: Clock;
  logger: Logger;
  settings: () => Pick<Settings, "mailbox">;
}

export const CUSTOM_TYPE_PREFIX = "pelegate-";

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class PiNotifier implements Notifier {
  readonly #deps: PiNotifierDeps;
  #ctx?: ExtensionContext;
  #openDialogs = 0;
  #held: {
    notice: OwnerNotice;
    onDelivered?: () => void;
    onFailed?: (error: unknown) => void;
  }[] = [];
  #deferTimer?: TimerHandle;
  /** Queued in pi's steering or follow-up queue, waiting for `message_end`; keyed by `details`. */
  #awaiting = new Map<
    object,
    { onDelivered?: () => void; onFailed?: (error: unknown) => void; kind: string }
  >();
  #unsubscribe: Unsubscribe[] = [];
  #disposed = false;

  constructor(deps: PiNotifierDeps) {
    this.#deps = deps;
  }

  /** Capture the latest context from pi events and track open dialogs. Returns the detach function. */
  attach(): Unsubscribe {
    const { pi } = this.#deps;
    const capture = (_event: unknown, ctx: ExtensionContext) => {
      if (!this.#disposed) this.#ctx = ctx;
    };
    this.#unsubscribe.push(
      pi.on("session_start", capture),
      pi.on("before_agent_start", capture),
      pi.on("agent_start", capture),
      pi.on("agent_end", capture),
      pi.on("agent_settled", (event, ctx) => {
        capture(event, ctx);
        this.#failUnconfirmed();
      }),
      pi.on("message_end", (event) => this.#confirm(event.message)),
      pi.on("turn_start", capture),
      pi.on("turn_end", capture),
      pi.on("input", capture),
      pi.on("ui_prompt_start", (_event, ctx) => {
        capture(_event, ctx);
        this.#openDialogs += 1;
      }),
      pi.on("ui_prompt_end", (_event, ctx) => {
        capture(_event, ctx);
        this.#openDialogs = Math.max(0, this.#openDialogs - 1);
        if (this.#openDialogs === 0) this.#releaseHeld();
      }),
    );
    return () => this.dispose();
  }

  deliver(
    notice: OwnerNotice,
    onDelivered?: () => void,
    onFailed?: (error: unknown) => void,
  ): void {
    if (this.#disposed) {
      throw new Error(
        "The pi notifier was shut down with the session, so the notice was not delivered; it is tried again when the session restarts.",
      );
    }
    if (this.#openDialogs > 0 || this.#held.length > 0) {
      this.#held.push({
        notice,
        ...(onDelivered ? { onDelivered } : {}),
        ...(onFailed ? { onFailed } : {}),
      });
      this.#deferTimer ??= this.#deps.clock.setTimeout(() => {
        this.#deferTimer = undefined;
        this.#openDialogs = 0;
        this.#releaseHeld();
      }, this.#deps.settings().mailbox.dialogDeferMaxMs);
      return;
    }
    this.#send(notice, onDelivered, onFailed);
  }

  alert(text: string, level: "info" | "warning" | "error"): void {
    const ctx = this.#liveContext();
    if (ctx) {
      try {
        ctx.ui.notify(text, level);
        return;
      } catch (error) {
        this.#ctx = undefined;
        this.#deps.logger.warn("pi notifier: ui.notify failed", { error: errorText(error) });
      }
    }
    const log = level === "warning" ? "warn" : level;
    this.#deps.logger[log](`pelegate alert: ${text}`);
  }

  /** Detach from pi and send what is still held. Idempotent. */
  dispose(): void {
    if (this.#disposed) return;
    this.#releaseHeld(false);
    this.#disposed = true;
    this.#deferTimer?.cancel();
    this.#deferTimer = undefined;
    // No receipt and no failure: the caller leaves the records unprocessed (see the header).
    this.#awaiting.clear();
    for (const off of this.#unsubscribe.splice(0)) {
      try {
        off();
      } catch (error) {
        this.#deps.logger.warn("pi notifier: detaching a handler failed", {
          error: errorText(error),
        });
      }
    }
    this.#ctx = undefined;
  }

  /** `receipts` false: send what is held but give no receipt (shutdown; see the header). */
  #releaseHeld(receipts = true): void {
    this.#deferTimer?.cancel();
    this.#deferTimer = undefined;
    const held = this.#held;
    this.#held = [];
    for (const { notice, onDelivered, onFailed } of held) {
      try {
        this.#send(notice, receipts ? onDelivered : undefined, receipts ? onFailed : undefined);
      } catch (error) {
        if (receipts) this.#failed(onFailed, error);
        this.#deps.logger.error("pi notifier: a held notice was rejected by pi", {
          error: errorText(error),
          kind: notice.kind,
        });
        this.alert(
          `pelegate could not deliver a held ${notice.kind} notice${notice.from ? ` from "${notice.from}"` : ""}: ${errorText(error)} Run list_agents to see the agent's state and read_evidence to read its results.`,
          "error",
        );
      }
    }
  }

  #send(notice: OwnerNotice, onDelivered?: () => void, onFailed?: (error: unknown) => void): void {
    const wake = notice.wake !== false;
    const streaming = this.#streaming();
    const details = {
      ...notice.details,
      ...(notice.from !== undefined ? { from: notice.from } : {}),
    };
    // Queued in pi's memory until the running turn takes it: wait for message_end (header).
    const queued = wake && streaming && (onDelivered !== undefined || onFailed !== undefined);
    if (queued) {
      this.#awaiting.set(details, {
        ...(onDelivered ? { onDelivered } : {}),
        ...(onFailed ? { onFailed } : {}),
        kind: notice.kind,
      });
    }
    let result: unknown;
    try {
      result = this.#deps.pi.sendMessage(
        {
          customType: `${CUSTOM_TYPE_PREFIX}${notice.kind}`,
          content: notice.content,
          display: true,
          details,
        },
        {
          triggerTurn: wake,
          ...(streaming ? { deliverAs: wake ? "steer" : "followUp" } : {}),
        },
      );
    } catch (error) {
      this.#awaiting.delete(details);
      throw error;
    }
    wakePiBg(this.#deps.pi.events, `notice:${notice.kind}`);
    // pi's sendMessage is synchronous, but a host may return a promise; never leave it unhandled.
    if (result instanceof Promise) {
      result.then(
        () => {
          if (!queued) this.#receipt(onDelivered);
        },
        (error: unknown) => {
          this.#deps.logger.error("pi notifier: pi rejected a notice", {
            error: errorText(error),
          });
          // A queued notice already confirmed or failed by an event is settled: never twice.
          if (queued && !this.#awaiting.delete(details)) return;
          this.#failed(onFailed, error);
        },
      );
      return;
    }
    if (!queued) this.#receipt(onDelivered);
  }

  /** pi's `message_end`: a queued notice entered the session, so its receipt is due. */
  #confirm(message: unknown): void {
    if (this.#awaiting.size === 0 || typeof message !== "object" || message === null) return;
    const details = (message as { details?: unknown }).details;
    if (typeof details !== "object" || details === null) return;
    const entry = this.#awaiting.get(details);
    if (!entry) return;
    this.#awaiting.delete(details);
    this.#receipt(entry.onDelivered);
  }

  /** pi's `agent_settled`: a queued notice not confirmed by now was dropped from pi's queue. */
  #failUnconfirmed(): void {
    if (this.#awaiting.size === 0) return;
    const dropped = [...this.#awaiting.values()];
    this.#awaiting.clear();
    for (const { onFailed, kind } of dropped) {
      this.#deps.logger.warn("pi notifier: a queued notice was dropped before the model saw it", {
        kind,
      });
      this.#failed(
        onFailed,
        new Error(
          `pi dropped the queued ${kind} notice before the model saw it (the turn was aborted and its queue cleared); pelegate sends it again.`,
        ),
      );
    }
  }

  /** A failure handler that throws must not escape into pi's promise handling. */
  #failed(onFailed: ((error: unknown) => void) | undefined, error: unknown): void {
    try {
      onFailed?.(error);
    } catch (handlerError) {
      this.#deps.logger.error("pi notifier: a delivery failure handler threw", {
        error: errorText(handlerError),
      });
    }
  }

  /** A receipt that throws must not turn an accepted notice into a failed one. */
  #receipt(onDelivered: (() => void) | undefined): void {
    try {
      onDelivered?.();
    } catch (error) {
      this.#deps.logger.error("pi notifier: a delivery receipt handler threw", {
        error: errorText(error),
      });
    }
  }

  /** True unless the captured context says the session is idle. */
  #streaming(): boolean {
    const ctx = this.#liveContext();
    if (!ctx) return true;
    try {
      return !ctx.isIdle();
    } catch {
      this.#ctx = undefined;
      return true;
    }
  }

  #liveContext(): ExtensionContext | undefined {
    return this.#disposed ? undefined : this.#ctx;
  }
}
