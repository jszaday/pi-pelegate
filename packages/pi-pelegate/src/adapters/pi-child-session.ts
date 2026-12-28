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
//   for a prompt. It is always passed: an idle session ignores it and takes the text as a new turn,
//   and a text sent before that turn started joins its queue instead of being refused.
// - A sent message is not delivered yet. pi 1.12.0's Escape handler and, in its interactive mode,
//   `ctx.abort()` take every queued message out of the queue (`restoreQueuedMessagesToEditor`) and
//   put the texts in the terminal's editor, unsent. So `sendUserMessage` reports a text as
//   taken only at the `message_end` of a user message that holds it, and as dropped when an aborted
//   run settles without one. A text queued after its run's signal aborted came after the removal and
//   is still queued, unless pi says nothing is. Another extension may rewrite a text, so after a user message that
//   holds none of them, an abort reports the rest as unknown, not dropped. A run that ends normally has emptied its queue, so a
//   text not seen by then counts as taken (another extension rewrote it, or a person took it into the
//   editor).
// - A child is bound to the session the owner started: its runtime state, mailbox identity and run
//   id all name that session. `session_before_switch` (`reason` new or resume) and
//   `session_before_fork` are cancelled with a notice at the child's terminal, so the runtime's session id
//   cannot drift from its state (#29; pi-herdsman cancelled the same events). pi 1.10 lets an
//   extension cancel both (`SessionBeforeSwitchResult`, `SessionBeforeForkResult`). `/tree`
//   navigation stays inside the same session and is not cancelled.
// - The launch turn (#367). pi's interactive mode subscribes to the agent only after the extensions'
//   `session_start` handlers ran, so a turn started from there runs unseen by pi's status reporter,
//   which reports `idle` for the whole turn. pi sends its CLI initial message after it subscribed,
//   so a child is launched with a constant marker as that message (`launchMarker`), and the
//   `input` handler replaces it with the runtime's first record (`onLaunchTurn`), or answers
//   `handled` when there is nothing to deliver. Only the first interactive input that ends with
//   the marker counts, and only in the session pi started the process with (`session_start`
//   reason `startup`): a `/reload` gets no initial message. Text before the marker (pi's `@file`
//   arguments) is kept in front. pi refuses its initial message while a run streams, so the launch
//   turn is declined, and the runtime injects as usual, when pi is busy as the marker arrives, when
//   a run starts before it (another extension's), or when one started while the runtime answered
//   (the text is handed back); the marker is still answered. After the take, only
//   a run whose `before_agent_start` prompt carries the runtime's text is the launch turn's, and its
//   `agent_start` is reported (`started`). A run another extension starts in between is not: pi
//   then either refuses the initial message (still streaming when it gets there) or runs it after,
//   and no event tells which, so the runtime's bound resends the record if it never starts. A
//   disposed adapter keeps
//   answering the marker (`handled`, or the text the runtime already gave, which stays unmarked and
//   may come again), unless it yields to another live copy (`dispose({ yieldLaunch: true })`).
//   TODO(#435): remove once pi subscribes to the agent before binding extensions at startup.
// - The model is reported as `provider/id`, as pi's `--model` flag spells it.
// - Usage is summed over every entry of the session file the way pi's footer and `/session` sum
//   it (`getSessionStats`, core/usage-totals.js in pi 1.8.0): assistant messages, tool results
//   that carry usage, `usage` entries, and compaction and branch-summary entries with usage. pi
//   does not export that helper, so `sessionUsageTotals` restates it. pi prices in one currency
//   and prints it as `$`; it exposes no currency field, so none is published.

import {
  buildSessionProjection,
  type BeforeAgentStartEvent,
  type ContextEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type InputEvent,
  type InputEventResult,
  type SessionBeforeCompactEvent,
  type SessionBeforeForkEvent,
  type SessionBeforeSwitchEvent,
  type SessionCompactFailedEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { wakePiBg } from "./pi-bg-wake.ts";
import { PiRunState } from "./pi-run-state.ts";
import type { PiEventEmitter } from "./pi-bg-tasks.ts";
import type { UsageTotals } from "@jszaday/pelegate/ports/records";
import type {
  ChildSession,
  ContextUsage,
  InjectMode,
  LaunchTurn,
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

/** A user message pi holds in its queue, waiting to be seen at `message_end`. */
interface QueuedText {
  text: string;
  receipt: (taken: boolean | undefined) => void;
  /** Queued after the run was aborted, so the abort did not remove it. */
  afterAbort: boolean;
  /** A user message entered the session since, that may be this text rewritten by an extension. */
  unsure: boolean;
}

/** customType of the entry that carries a before-settle nudge into the session. */
const NUDGE_TYPE = "pelegate-background-tasks";

/** Shown at the child's terminal when a switch or fork is cancelled: cause, then action. */
const SESSION_LOCKED =
  "pelegate cancelled this session change: this agent is bound to the session the owner started, and switching or forking would leave its run state pointing at another session. Stay in this session, or ask the owner to stop this agent and delegate again.";

/** `ctx.isIdle()`, read as busy when the context is no longer usable. */
function isIdle(ctx: ExtensionContext): boolean {
  try {
    return ctx.isIdle();
  } catch {
    return false;
  }
}

const NO_CONTEXT =
  "pi has not delivered a session event to pelegate yet, so the child session is not available";

/** Options for the adapter the child root builds when pi loads the extension. */
export interface PiChildSessionOptions {
  /**
   * The constant initial message this pi process was launched with (#367), when its argv carries
   * one; absent: no launch turn, every record is injected with `sendUserMessage`.
   */
  launchMarker?: string;
}

interface LaunchState {
  marker: string;
  /** pi's initial message (the marker) is still to come: the first `session_start` was `startup`. */
  expected: boolean;
  /** `open` until the runtime's text was taken or the turn declined. */
  turn: "open" | "taken" | "declined";
  listener?: LaunchTurn;
  /** The runtime's text, handed to pi; cleared once its run started or the turn was declined. */
  pending?: string;
  /** The next run's `before_agent_start` carried `pending`: its `agent_start` is the launch turn's. */
  ours: boolean;
}

export class PiChildSession implements ChildSession {
  readonly #pi: PiChildHost;
  readonly #launch: LaunchState | undefined;
  #offInput: Unsubscribe | undefined;
  readonly #listeners = new Set<(info: SettledInfo) => void>();
  readonly #beforeSettle = new Set<() => string | undefined>();
  readonly #compaction = new Set<
    (reason: "threshold" | "overflow", willRetry: boolean) => { cancel: true } | void
  >();
  readonly #compactFailed = new Set<(reason: "threshold" | "overflow") => void>();
  readonly #contextProviders = new Set<() => HiddenMessage | undefined>();
  readonly #off: Unsubscribe[] = [];
  readonly #run = new PiRunState();
  #ctx: ExtensionContext | undefined;
  #observation: Observation = {};
  #queued: QueuedText[] = [];
  #usageCache: { key: string; usage: UsageTotals } | undefined;
  #disposed = false;

  constructor(pi: PiChildHost, options: PiChildSessionOptions = {}) {
    this.#pi = pi;
    this.#launch =
      options.launchMarker === undefined || options.launchMarker === ""
        ? undefined
        : { marker: options.launchMarker, expected: false, turn: "open", ours: false };
    const capture =
      <E, R = void>(handler?: (event: E, ctx: ExtensionContext) => R) =>
      (event: E, ctx: ExtensionContext): R | undefined => {
        if (this.#disposed) return undefined;
        this.#ctx = ctx;
        return handler?.(event, ctx);
      };
    this.#off.push(
      pi.on(
        "session_start",
        capture((event: { reason?: string }) => {
          const launch = this.#launch;
          // Only the session pi started with gets the initial message.
          if (launch && launch.turn === "open") launch.expected = event.reason === "startup";
        }),
      ),
    );
    // Kept after dispose (see the header), so not in #off.
    if (this.#launch) this.#offInput = pi.on("input", (event, ctx) => this.#onInput(event, ctx));
    this.#off.push(...this.#run.attach(pi));
    this.#off.push(
      pi.on(
        "message_end",
        capture((event: { message?: unknown }) => this.#seen(event.message)),
      ),
    );
    // Events that only refresh the context.
    for (const name of ["turn_start", "model_select", "thinking_level_select"] as const)
      this.#off.push((pi.on as (n: string, h: unknown) => Unsubscribe)(name, capture()));
    if (this.#launch)
      this.#off.push(
        pi.on(
          "before_agent_start",
          capture((event: BeforeAgentStartEvent) => this.#onBeforeAgentStart(event)),
        ),
      );
    this.#off.push(
      pi.on(
        "agent_start",
        capture(() => {
          this.#observation = {};
          this.#onAgentStart();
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
          // Before the listeners: they decide what becomes of a dropped text.
          this.#endQueued(event.aborted, ctx);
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

  /** A user message entered the session: the queued text it holds is taken. */
  #seen(message: unknown): void {
    if (this.#queued.length === 0) return;
    const { role, content } = (message ?? {}) as { role?: unknown; content?: unknown };
    if (role !== "user") return;
    const text = contentText(content);
    // Exact first: one queued text can be part of another.
    let at = this.#queued.findIndex((q) => q.text === text);
    if (at === -1) at = this.#queued.findIndex((q) => text.includes(q.text));
    if (at !== -1) this.#queued.splice(at, 1)[0]!.receipt(true);
    // Another extension's input handler may have rewritten any of them: nothing says which.
    else for (const entry of this.#queued) entry.unsure = true;
  }

  /** A run settled: each text still queued was removed by its abort, or is accounted for. */
  #endQueued(aborted: boolean, ctx: ExtensionContext): void {
    const waiting = this.#queued.splice(0);
    const stillQueued = aborted && ctx.hasPendingMessages?.() !== false;
    for (const entry of waiting) {
      if (stillQueued && entry.afterAbort) this.#queued.push({ ...entry, afterAbort: false });
      else entry.receipt(!aborted || (entry.unsure ? undefined : false));
    }
  }

  /** pi's `input` event while a launch marker may come (#367). Never throws. */
  async #onInput(event: InputEvent, ctx: ExtensionContext): Promise<InputEventResult> {
    const launch = this.#launch!;
    if (!launch.expected || event.source !== "interactive" || !event.text.endsWith(launch.marker))
      return { action: "continue" };
    // The marker comes once: later input is ordinary input, even the same text typed by hand.
    launch.expected = false;
    const before = event.text.slice(0, event.text.length - launch.marker.length);
    let text: string | undefined;
    if (launch.turn === "open") {
      if (isIdle(ctx) && !this.#disposed && launch.listener) {
        launch.turn = "taken";
        try {
          text = await launch.listener.take();
        } catch {
          text = undefined;
        }
        // A run that started while the runtime answered (startup runs unawaited) would make pi
        // refuse the initial message: the text goes back to the runtime, to send once pi is idle.
        if (text !== undefined && !isIdle(ctx)) {
          text = undefined;
          this.#declineLaunch(launch);
        }
      } else this.#declineLaunch(launch);
    }
    // Text the runtime gave and did not get back goes to pi, even if the adapter was disposed meanwhile.
    const combined = before + (text ?? "");
    if (combined === "") return { action: "handled" };
    if (text !== undefined) launch.pending = text;
    return { action: "transform", text: combined };
  }

  /**
   * A run is starting after the take: the launch turn's own when its prompt carries the runtime's
   * text (other input handlers may extend it, never drop it). Another run is not the launch turn's,
   * and does not decline it: pi may still run the initial message after it.
   */
  #onBeforeAgentStart(event: BeforeAgentStartEvent): void {
    const launch = this.#launch;
    if (launch?.pending === undefined) return;
    // Run preparation can fail after this event, before agent_start. Judge each new trigger.
    launch.ours = event.messageType === "user" && event.prompt.includes(launch.pending);
  }

  /** A run started: the launch turn's own, or one that came first and so declines it. */
  #onAgentStart(): void {
    const launch = this.#launch;
    if (!launch) return;
    if (launch.ours) {
      launch.ours = false;
      launch.pending = undefined;
      try {
        launch.listener?.started();
      } catch {
        // The runtime's own bound sends the record again.
      }
    } else if (launch.expected && launch.turn === "open") this.#declineLaunch(launch);
  }

  #declineLaunch(launch: LaunchState): void {
    launch.turn = "declined";
    try {
      launch.listener?.decline();
    } catch {
      // The runtime's own bound sends a held record.
    }
  }

  /** See `ChildSession.onLaunchTurn`: true while pi's initial message is still to come. */
  onLaunchTurn(turn: LaunchTurn): boolean {
    const launch = this.#launch;
    if (!launch || this.#disposed || !launch.expected || launch.turn !== "open" || launch.listener)
      return false;
    launch.listener = turn;
    return true;
  }

  #refuseSessionChange(ctx: ExtensionContext): { cancel: true } {
    try {
      ctx.ui.notify(SESSION_LOCKED, "warning");
    } catch {
      // A stale or UI-less context: the cancel below is what protects the session.
    }
    return { cancel: true };
  }

  /**
   * Detaches every pi subscription but the launch marker's (#367), which stays to answer the marker
   * unless `yieldLaunch` hands it to another live copy of the extension. Idempotent; call from
   * `session_shutdown`.
   */
  dispose(options: { yieldLaunch?: boolean } = {}): void {
    if (options.yieldLaunch) {
      this.#offInput?.();
      this.#offInput = undefined;
    }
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

  /**
   * Keeps one copy of `provide`'s message in front of the model. A run that starts without it
   * stores it. When a compaction inside a run drops it, the next request gets it and it is stored
   * at that turn's end. An older text of the same kind stays in history but is left out of
   * requests. The pi handlers are added here, so a child that asks for nothing has none.
   */
  keepNotice(provide: () => HiddenMessage | undefined): void {
    const stored = (notice: HiddenMessage) =>
      this.guidanceVisible(notice.customType, notice.details.sessionId, notice.content);
    this.#off.push(
      this.#pi.on("before_agent_start", (_event, ctx) => {
        if (this.#disposed) return undefined;
        this.#ctx = ctx;
        const notice = provide();
        if (!notice || stored(notice)) return undefined;
        return { message: { ...notice, display: false } };
      }),
      this.#pi.on("context", (event: ContextEvent, ctx) => {
        if (this.#disposed) return undefined;
        this.#ctx = ctx;
        const notice = provide();
        if (!notice) return undefined;
        let current = false;
        const messages = event.messages.filter((message) => {
          const m = message as { role?: string; customType?: string; content?: unknown };
          const { details } = message as { details?: { sessionId?: string } };
          if (m.role !== "custom" || m.customType !== notice.customType) return true;
          if (details?.sessionId !== notice.details.sessionId) return true;
          const same = contentText(m.content) === notice.content;
          current ||= same;
          return same;
        });
        if (current) return messages.length === event.messages.length ? undefined : { messages };
        if (!stored(notice)) this.sendHidden(notice);
        messages.push({ ...notice, role: "custom", display: false, timestamp: Date.now() });
        return { messages };
      }),
    );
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

  /**
   * Whether a hidden message of `customType` for `sessionId`, with `content` when given, is in the
   * session's visible history.
   */
  guidanceVisible(customType: string, sessionId: string, content?: string): boolean {
    // pi's own projection: it drops entries a compaction summarized away and applies context edits.
    const branch = this.#ctx?.sessionManager.getBranch() ?? [];
    return buildSessionProjection(branch as SessionEntry[]).entries.some(
      ({ sourceEntry, messages }) =>
        sourceEntry.type === "custom_message" &&
        sourceEntry.customType === customType &&
        (sourceEntry.details as { sessionId?: string } | undefined)?.sessionId === sessionId &&
        messages.length > 0 &&
        (content === undefined || contentText(sourceEntry.content) === content),
    );
  }

  /** What a hidden notice to the model needs from this adapter. */
  get notices(): this {
    return this;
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

  sendUserMessage(
    text: string,
    mode: InjectMode,
    _id?: string,
    receipt?: (taken: boolean | undefined) => void,
  ): "queued" | void {
    const ctx = this.#require("inject a message");
    // Held before the send, which may emit `message_end` before it returns. An idle send too: the
    // text is in the session only once its run started.
    const entry = receipt
      ? { text, receipt, afterAbort: ctx.signal?.aborted === true, unsure: false }
      : undefined;
    if (entry) this.#queued.push(entry);
    try {
      // Always with `deliverAs`, which pi applies only while a run streams: pi starts a run some time
      // after this returns, and a second text sent meanwhile would be refused without it.
      this.#pi.sendUserMessage(text, { deliverAs: mode === "steer" ? "steer" : "followUp" });
    } catch (error) {
      this.#queued = this.#queued.filter((q) => q !== entry);
      throw error;
    }
    wakePiBg(this.#pi.events, `inject:${mode}`);
    return entry ? "queued" : undefined;
  }

  /** See `ChildSession.canTakeMessage`: pi refuses a user message while it compacts (#385). */
  canTakeMessage(): boolean {
    return !this.#run.busyWithoutRun(this.#ctx);
  }

  /** See `ChildSession.aborting`: pi's loop still adds queued messages to an aborted turn. */
  aborting(): boolean {
    return !this.isIdle() && this.#ctx?.signal?.aborted === true;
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
