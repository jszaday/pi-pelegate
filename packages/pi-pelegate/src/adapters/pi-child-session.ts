// ChildSession over pi 1.8.0: injects user messages, aborts, reports settles, and answers the
// child runtime's questions about its own session (design section 2.4, amendment F3).
//
// Decisions:
// - pi hands an ExtensionContext only to event handlers, so the adapter subscribes to the events
//   a child sees and keeps the latest context (F3). Every call that needs the context says what
//   to do when none has arrived yet.
// - `agent_settled` carries only `aborted`. The final text and any model error are taken from
//   the last assistant `turn_end` of the run (reset on `agent_start`), so an earlier failed turn
//   never leaks into a later run, and a completed retry supersedes an earlier error candidate.
// - A run about to settle (`agent_before_settle`) asks the listeners for a nudge; the first text
//   returned is appended as a visible custom message entry (`display: true`, so the child's
//   terminal shows why it took another turn) with `continue: true`, which pi answers with one
//   more turn. The boundary is skipped for an aborted run, and a listener that throws is ignored, so a bug in a nudge never blocks a settle.
// - While the session is streaming, a message needs `deliverAs`: `steer` for a steer, `followUp`
//   for a prompt. An idle session takes it as a new turn.
// - A child is bound to the session the owner started: its runtime state, mailbox identity and run
//   id all name that session. `session_before_switch` (`reason` new or resume) and
//   `session_before_fork` are cancelled with a notice at the child's terminal, so the runtime's session id
//   cannot drift from its state (#29; pi-herdsman cancelled the same events). pi 1.10 lets an
//   extension cancel both (`SessionBeforeSwitchResult`, `SessionBeforeForkResult`). `/tree`
//   navigation stays inside the same session and is not cancelled.
// - The model is reported as `provider/id`, as pi's `--model` flag spells it.
// - Usage is summed over every entry of the session file the way pi's footer and `/session` sum
//   it (`getSessionStats`, core/usage-totals.js in pi 1.8.0): assistant messages, tool results
//   that carry usage, `usage` entries, and compaction and branch-summary entries with usage. pi
//   does not export that helper, so `sessionUsageTotals` restates it. pi prices in one currency
//   and prints it as `$`; it exposes no currency field, so none is published.

import {
  buildSessionProjection,
  type ContextEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionBeforeForkEvent,
  type SessionBeforeSwitchEvent,
  type SessionCompactFailedEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { wakePiBg } from "./pi-bg-wake.ts";
import type { PiEventEmitter } from "./pi-bg-tasks.ts";
import type { UsageTotals } from "@jszaday/pelegate/ports/records";
import type {
  ChildSession,
  ContextUsage,
  InjectMode,
  SettledInfo,
  Unsubscribe,
} from "@jszaday/pelegate/ports/runtime";

/** The part of pi's ExtensionAPI this adapter uses. */
export type PiChildHost = Pick<
  ExtensionAPI,
  "on" | "sendUserMessage" | "sendMessage" | "appendEntry"
> & {
  /** pi's event bus; present on a real pi, used to wake a waiting pi-bg task. */
  events?: PiEventEmitter;
};

/** A hidden custom message (same shape as the child runtime's `HiddenMessage`). */
export interface HiddenMessage {
  customType: string;
  content: string;
  details: { sessionId: string };
}

interface Observation {
  outcome?: "completed" | "aborted" | "error";
  text?: string;
  error?: string;
}

type Block = { type?: unknown; text?: unknown };

/** The text blocks of a message's content, joined; non-text blocks are ignored. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[])
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

function mapUsage(usage: ContextUsage | undefined): ContextUsage | undefined {
  return usage
    ? { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent }
    : undefined;
}

type PiUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: { total: number };
};

/** The usage an entry carries, by pi's footer rules; undefined for entries it does not count. */
function entryUsage(entry: unknown): PiUsage | undefined {
  const e = entry as {
    type?: string;
    usage?: PiUsage;
    message?: { role?: string; usage?: PiUsage };
  };
  if (e.type === "usage") return e.usage;
  if (e.type === "compaction" || e.type === "branch_summary") return e.usage;
  if (e.type !== "message") return undefined;
  if (e.message?.role === "assistant" || e.message?.role === "toolResult") return e.message.usage;
  return undefined;
}

const finite = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
/** Token counts are integers in the state schema; a provider's fractional count is rounded. */
const tokens = (value: unknown): number => Math.round(finite(value));

/** Cumulative usage of `entries`, summed as pi's footer sums it. */
export function sessionUsageTotals(entries: readonly unknown[]): UsageTotals {
  const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  for (const entry of entries) {
    const usage = entryUsage(entry);
    if (!usage) continue;
    totals.input += tokens(usage.input);
    totals.output += tokens(usage.output);
    totals.cacheRead += tokens(usage.cacheRead);
    totals.cacheWrite += tokens(usage.cacheWrite);
    totals.cost += finite(usage.cost?.total);
  }
  return totals;
}

/** customType of the entry that carries a before-settle nudge into the session. */
const NUDGE_TYPE = "pelegate-background-tasks";

/** Shown at the child's terminal when a switch or fork is cancelled: cause, then action. */
const SESSION_LOCKED =
  "pelegate cancelled this session change: this agent is bound to the session the owner started, and switching or forking would leave its run state pointing at another session. Stay in this session, or ask the owner to stop this agent and delegate again.";

const NO_CONTEXT =
  "pi has not delivered a session event to pelegate yet, so the child session is not available";

export class PiChildSession implements ChildSession {
  readonly #pi: PiChildHost;
  readonly #listeners = new Set<(info: SettledInfo) => void>();
  readonly #beforeSettle = new Set<() => string | undefined>();
  readonly #compaction = new Set<
    (reason: "threshold" | "overflow", willRetry: boolean) => { cancel: true } | void
  >();
  readonly #compactFailed = new Set<(reason: "threshold" | "overflow") => void>();
  readonly #contextProviders = new Set<() => HiddenMessage | undefined>();
  readonly #off: Unsubscribe[] = [];
  #ctx: ExtensionContext | undefined;
  #observation: Observation = {};
  #usageCache: { key: string; usage: UsageTotals } | undefined;
  #disposed = false;

  constructor(pi: PiChildHost) {
    this.#pi = pi;
    const capture =
      <E, R = void>(handler?: (event: E, ctx: ExtensionContext) => R) =>
      (event: E, ctx: ExtensionContext): R | undefined => {
        if (this.#disposed) return undefined;
        this.#ctx = ctx;
        return handler?.(event, ctx);
      };
    // Events that only refresh the context.
    for (const name of [
      "session_start",
      "turn_start",
      "message_end",
      "model_select",
      "thinking_level_select",
    ] as const)
      this.#off.push((pi.on as (n: string, h: unknown) => Unsubscribe)(name, capture()));
    this.#off.push(
      pi.on(
        "agent_start",
        capture(() => {
          this.#observation = {};
        }),
      ),
      pi.on(
        "turn_end",
        capture((event) => {
          const message = (event as { message?: Record<string, unknown> }).message;
          if (message?.role !== "assistant") return;
          const outcome = (event as { outcome?: Observation["outcome"] }).outcome;
          this.#observation = {
            outcome,
            text: contentText(message.content),
            ...(outcome === "error"
              ? {
                  error:
                    typeof message.errorMessage === "string" && message.errorMessage
                      ? message.errorMessage
                      : "the model returned an error without a message",
                }
              : {}),
          };
        }),
      ),
      pi.on(
        "session_before_compact",
        capture((event: SessionBeforeCompactEvent) => {
          if (event.reason === "manual") return undefined;
          let cancel = false;
          for (const listener of this.#compaction)
            if (listener(event.reason, event.willRetry)?.cancel) cancel = true;
          return cancel ? { cancel: true } : undefined;
        }),
      ),
      pi.on(
        "session_before_switch",
        capture((_event: SessionBeforeSwitchEvent, ctx) => this.#refuseSessionChange(ctx)),
      ),
      pi.on(
        "session_before_fork",
        capture((_event: SessionBeforeForkEvent, ctx) => this.#refuseSessionChange(ctx)),
      ),
      pi.on(
        "session_compact_failed",
        capture((event: SessionCompactFailedEvent) => {
          if (event.reason === "manual") return;
          for (const listener of this.#compactFailed) listener(event.reason);
        }),
      ),
      pi.on(
        "context",
        capture((event: ContextEvent) => {
          for (const provide of this.#contextProviders) {
            const guidance = provide();
            if (!guidance) continue;
            const visible = event.messages.some(
              (m) =>
                (m as { role?: string; customType?: string }).role === "custom" &&
                (m as { customType?: string }).customType === guidance.customType &&
                (m as { details?: { sessionId?: string } }).details?.sessionId ===
                  guidance.details.sessionId &&
                contentText((m as { content?: unknown }).content) === guidance.content,
            );
            if (visible) return undefined;
            return {
              messages: [
                ...event.messages,
                {
                  role: "custom" as const,
                  customType: guidance.customType,
                  content: guidance.content,
                  display: false,
                  details: guidance.details,
                  timestamp: Date.now(),
                },
              ],
            };
          }
          return undefined;
        }),
      ),
      pi.on(
        "agent_before_settle",
        capture((event) => {
          // A run that just failed gets no extra model call for a nudge, and an aborted run never
          // reaches this boundary.
          if ((event as { outcome?: string }).outcome !== "completed") return undefined;
          for (const listener of this.#beforeSettle) {
            let nudge: string | undefined;
            try {
              nudge = listener();
            } catch {
              continue;
            }
            if (!nudge) continue;
            return {
              entries: [
                ...event.entries,
                {
                  type: "custom_message" as const,
                  customType: NUDGE_TYPE,
                  content: nudge,
                  display: true,
                },
              ],
              continue: true,
            };
          }
          return undefined;
        }),
      ),
      pi.on(
        "agent_settled",
        capture((event: { aborted: boolean }, ctx) => {
          const seen = this.#observation;
          this.#observation = {};
          const usage = mapUsage(ctx.getContextUsage());
          const info: SettledInfo = {
            aborted: event.aborted,
            ...(seen.outcome === "completed" && seen.text !== undefined
              ? { finalText: seen.text }
              : {}),
            ...(seen.outcome === "error" && seen.error !== undefined ? { error: seen.error } : {}),
            ...(usage ? { contextUsage: usage } : {}),
          };
          for (const listener of this.#listeners) listener(info);
        }),
      ),
    );
  }

  #refuseSessionChange(ctx: ExtensionContext): { cancel: true } {
    try {
      ctx.ui.notify(SESSION_LOCKED, "warning");
    } catch {
      // A stale or UI-less context: the cancel below is what protects the session.
    }
    return { cancel: true };
  }

  /** Detaches every pi subscription. Idempotent; call from `session_shutdown`. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const off of this.#off.splice(0)) off();
    this.#listeners.clear();
    this.#beforeSettle.clear();
    this.#compaction.clear();
    this.#compactFailed.clear();
    this.#contextProviders.clear();
  }

  /**
   * pi is about to compact this session (threshold or overflow; manual compaction is not reported).
   * A listener returning `{ cancel: true }` cancels the compaction.
   */
  onBeforeCompact(
    listener: (reason: "threshold" | "overflow", willRetry: boolean) => { cancel: true } | void,
  ): Unsubscribe {
    this.#compaction.add(listener);
    return () => this.#compaction.delete(listener);
  }

  /** A compaction pi started failed or was aborted. */
  onCompactFailed(listener: (reason: "threshold" | "overflow") => void): Unsubscribe {
    this.#compactFailed.add(listener);
    return () => this.#compactFailed.delete(listener);
  }

  /** `provide` is asked on every request; a message it returns is appended to that request. */
  onContext(provide: () => HiddenMessage | undefined): Unsubscribe {
    this.#contextProviders.add(provide);
    return () => this.#contextProviders.delete(provide);
  }

  /** Stores a hidden message in the session without starting a turn. */
  sendHidden(message: HiddenMessage): void {
    this.#pi.sendMessage(
      {
        customType: message.customType,
        content: message.content,
        display: false,
        details: message.details,
      },
      { triggerTurn: false },
    );
  }

  /** Whether a hidden message of `customType` for `sessionId` is in the session's visible history. */
  guidanceVisible(customType: string, sessionId: string): boolean {
    // pi's own projection: it drops entries a compaction summarized away and applies context edits.
    const branch = this.#ctx?.sessionManager.getBranch() ?? [];
    return buildSessionProjection(branch as SessionEntry[]).entries.some(
      ({ sourceEntry, messages }) =>
        sourceEntry.type === "custom_message" &&
        sourceEntry.customType === customType &&
        (sourceEntry.details as { sessionId?: string } | undefined)?.sessionId === sessionId &&
        messages.length > 0,
    );
  }

  /** The retirement policy's view of this adapter (see the child runtime's `RetirementHost`). */
  get retirement(): this {
    return this;
  }

  #require(action: string): ExtensionContext {
    if (!this.#ctx)
      throw new Error(`${NO_CONTEXT}; cannot ${action}. Wait for session_start, or run /reload`);
    return this.#ctx;
  }

  sendUserMessage(text: string, mode: InjectMode): void {
    const streaming = !this.#require("inject a message").isIdle();
    this.#pi.sendUserMessage(
      text,
      streaming ? { deliverAs: mode === "steer" ? "steer" : "followUp" } : undefined,
    );
    wakePiBg(this.#pi.events, `inject:${mode}`);
  }

  abort(): void {
    this.#ctx?.abort();
  }

  isIdle(): boolean {
    return this.#ctx?.isIdle() ?? true;
  }

  onSettled(listener: (info: SettledInfo) => void): Unsubscribe {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onBeforeSettle(listener: () => string | undefined): Unsubscribe {
    this.#beforeSettle.add(listener);
    return () => this.#beforeSettle.delete(listener);
  }

  sessionId(): string {
    return this.#require("read the session id").sessionManager.getSessionId();
  }

  sessionFile(): string | undefined {
    return this.#ctx?.sessionManager.getSessionFile() ?? undefined;
  }

  contextUsage(): ContextUsage | undefined {
    return mapUsage(this.#ctx?.getContextUsage());
  }

  /**
   * Re-summed only when the session, its leaf or its entry count changed (pi's footer caches the
   * same way), so an idle child's pulse does not walk the whole file.
   */
  sessionUsage(): UsageTotals | undefined {
    const manager = this.#ctx?.sessionManager;
    if (!manager) return undefined;
    const count = (manager as { getEntryCount?: () => number }).getEntryCount?.();
    const key = `${manager.getSessionId()}\u0000${manager.getLeafId?.() ?? ""}\u0000${count ?? ""}`;
    if (this.#usageCache?.key !== key)
      this.#usageCache = { key, usage: sessionUsageTotals(manager.getEntries()) };
    return { ...this.#usageCache.usage };
  }

  model(): { id: string; thinking?: string } | undefined {
    const ctx = this.#ctx;
    if (!ctx?.model) return undefined;
    return {
      id: `${ctx.model.provider}/${ctx.model.id}`,
      ...(ctx.thinkingLevel ? { thinking: ctx.thinkingLevel } : {}),
    };
  }

  appendEntry(customType: string, data: unknown): void {
    this.#pi.appendEntry(customType, data);
  }
}
