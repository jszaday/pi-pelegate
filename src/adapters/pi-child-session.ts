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
// - While the session is streaming, a message needs `deliverAs`: `steer` for a steer, `followUp`
//   for a prompt. An idle session takes it as a new turn.
// - The model is reported as `provider/id`, as pi's `--model` flag spells it.

import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import type {
  ChildSession,
  ContextUsage,
  InjectMode,
  SettledInfo,
  Unsubscribe,
} from "../ports/runtime.ts";

/** The part of pi's ExtensionAPI this adapter uses. */
export type PiChildHost = Pick<ExtensionAPI, "on" | "sendUserMessage" | "appendEntry">;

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

const NO_CONTEXT =
  "pi has not delivered a session event to pelegate yet, so the child session is not available";

export class PiChildSession implements ChildSession {
  readonly #pi: PiChildHost;
  readonly #listeners = new Set<(info: SettledInfo) => void>();
  readonly #compaction = new Set<(reason: "threshold" | "overflow") => void>();
  readonly #off: Unsubscribe[] = [];
  #ctx: ExtensionContext | undefined;
  #observation: Observation = {};
  #disposed = false;

  constructor(pi: PiChildHost) {
    this.#pi = pi;
    const capture =
      <E>(handler?: (event: E, ctx: ExtensionContext) => void) =>
      (event: E, ctx: ExtensionContext) => {
        if (this.#disposed) return;
        this.#ctx = ctx;
        handler?.(event, ctx);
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
          if (event.reason === "manual") return;
          for (const listener of this.#compaction) listener(event.reason);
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

  /** Detaches every pi subscription. Idempotent; call from `session_shutdown`. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const off of this.#off.splice(0)) off();
    this.#listeners.clear();
    this.#compaction.clear();
  }

  /** pi is about to compact this session (threshold or overflow; manual compaction is not reported). */
  onCompaction(listener: (reason: "threshold" | "overflow") => void): Unsubscribe {
    this.#compaction.add(listener);
    return () => this.#compaction.delete(listener);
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

  sessionId(): string {
    return this.#require("read the session id").sessionManager.getSessionId();
  }

  sessionFile(): string | undefined {
    return this.#ctx?.sessionManager.getSessionFile() ?? undefined;
  }

  contextUsage(): ContextUsage | undefined {
    return mapUsage(this.#ctx?.getContextUsage());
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
