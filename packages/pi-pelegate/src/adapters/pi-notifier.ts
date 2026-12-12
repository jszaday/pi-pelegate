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
// Delivery receipt: `deliver(notice, onDelivered, onFailed)` calls `onDelivered` only once pi
// accepted the message (`sendMessage` returned, or its promise resolved), so for a held notice that
// is after the dialog closed. A rejection that comes after `deliver` returned (a promise that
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
      pi.on("agent_settled", capture),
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
    const result: unknown = this.#deps.pi.sendMessage(
      {
        customType: `${CUSTOM_TYPE_PREFIX}${notice.kind}`,
        content: notice.content,
        display: true,
        details: {
          ...notice.details,
          ...(notice.from !== undefined ? { from: notice.from } : {}),
        },
      },
      {
        triggerTurn: wake,
        ...(streaming ? { deliverAs: wake ? "steer" : "followUp" } : {}),
      },
    );
    wakePiBg(this.#deps.pi.events, `notice:${notice.kind}`);
    // pi's sendMessage is synchronous, but a host may return a promise; never leave it unhandled.
    if (result instanceof Promise) {
      result.then(
        () => this.#receipt(onDelivered),
        (error: unknown) => {
          this.#deps.logger.error("pi notifier: pi rejected a notice", {
            error: errorText(error),
          });
          this.#failed(onFailed, error);
        },
      );
      return;
    }
    this.#receipt(onDelivered);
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
