// The child side of owner approval for gated tool calls (#235; docs/design-tool-approval.md).
// Decisions:
// - One held call at most. pi preflights the calls of one assistant message in turn, but the calls
//   a codemode script makes in parallel reach the gate together; a second request while one is
//   pending is denied with a cause, not queued.
// - Every path that does not end in an owner's approval ends in a denial that states the cause: a
//   gated call never runs because something is missing, late or broken (fail closed).
// - The state field (`pendingApproval`) is set before the wait and cleared by whatever ends it, in
//   one place (`#finish`), so the owner's view, the inactivity rule and the answer check agree.
// - What the child sees of a decision names the deciding agent: it is an owner agent's decision,
//   never the user's approval (FM-04).
// ChildRuntime composes this class and stays the single writer of state.json: every state change
// and record write goes through the host callbacks it passes.

import { utf8Bytes } from "../core/fan-in.ts";
import type { ApprovalVerdict, ToolApprovalGate, ToolCallToApprove } from "../ports/approval.ts";
import type { ApprovalAnswerRecord, PendingApproval } from "../ports/records.ts";
import type { TimerHandle } from "../ports/runtime.ts";
import { APPROVAL_RECORD_RESERVE_BYTES, type Settings } from "../settings/schema.ts";

/** What the child runtime lends this class: time, ids, the record writes and the state changes. */
export interface ApprovalHost {
  /** The runtime started and has not stopped. */
  ready(): boolean;
  /** The active, unsettled assignment's request id, or undefined (settling, settled, none). */
  assignment(): string | undefined;
  /** Tools approved for the rest of this assignment. */
  grants(): readonly string[];
  settings(): Pick<Settings, "approval" | "mailbox">;
  newId(): string;
  now(): number;
  setTimeout(fn: () => void, delayMs: number): TimerHandle;
  /** Appends the request record. Throws with the cause when it cannot be written. */
  appendRequest(record: {
    id: string;
    requestId: string;
    toolName: string;
    args: Record<string, unknown>;
    expiresAt: number;
  }): Promise<void>;
  /** Removes a request record whose state write failed. */
  discardRequest(id: string): void;
  /** Sets the pending field. Throws when the state cannot be written. */
  begin(pending: PendingApproval, requestId: string): void;
  /** Clears the pending field, records how it ended and adds a run-scoped grant. */
  settle(end: {
    id: string;
    tool: string;
    outcome: "approved" | "denied" | "expired" | "withdrawn";
    grant?: string;
    decidedBy?: string;
  }): void;
  /** Removes a run-scoped grant. */
  revoke(tool: string): void;
  /** Tells the owner a call was denied without an answer. */
  notifyOwner(text: string, requestId: string): Promise<void>;
  /** The view changed (status rows, widget). */
  changed(): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

interface Held {
  id: string;
  tool: string;
  requestId: string;
  waitMs: number;
  signal: AbortSignal | undefined;
  timer: TimerHandle;
  onAbort: () => void;
  resolve: (verdict: ApprovalVerdict) => void;
}

type Outcome = "approved" | "denied" | "expired" | "withdrawn";

interface Extras {
  decidedBy?: string;
  grant?: string;
  /** The model-visible text of a denial. */
  text?: string;
}

const MS_PER_SECOND = 1000; // pelegate-protocol: milliseconds in a second

const deny = (reason: string): ApprovalVerdict => ({ allow: false, reason });

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const withdrawnText = (tool: string): string =>
  `The call to ${tool} was not run: the wait for the owner's approval was cancelled (the run was interrupted or stopped), and the request was withdrawn. If you still need it after you resume, call it again.`;

/** The largest argument payload routed to the owner: the setting, clamped to what the mailbox can carry. */
export function argsLimitBytes(settings: Pick<Settings, "approval" | "mailbox">): number {
  return Math.max(
    0,
    Math.min(
      settings.approval.argsMaxBytes,
      settings.mailbox.payloadLimitBytes - APPROVAL_RECORD_RESERVE_BYTES,
    ),
  );
}

/** "approved by owner agent X" / "denied by owner agent X": the deciding agent is always named. */
export const decidedText = (verb: "approved" | "denied", by: string): string =>
  `${verb} by owner agent ${by}`;

export class ToolApprovals implements ToolApprovalGate {
  readonly #host: ApprovalHost;
  /** Set before the first await of a hold, so a concurrent call is refused, not written beside it. */
  #busy = false;
  #held: Held | undefined;

  constructor(host: ApprovalHost) {
    this.#host = host;
  }

  /** The call held now, for the runtime's view. */
  pending(): { id: string; tool: string } | undefined {
    return this.#held ? { id: this.#held.id, tool: this.#held.tool } : undefined;
  }

  async hold(call: ToolCallToApprove, signal?: AbortSignal): Promise<ApprovalVerdict> {
    try {
      return await this.#hold(call, signal);
    } catch (error) {
      this.#host.warn("child-approval: the hold failed", { error: errorText(error) });
      return deny(
        `The call to ${call.toolName} was not run: pelegate could not hold it for the owner (${errorText(error)}). Do the work without it, or report back to your owner with notify_owner.`,
      );
    }
  }

  async #hold(call: ToolCallToApprove, signal?: AbortSignal): Promise<ApprovalVerdict> {
    const host = this.#host;
    const tool = call.toolName;
    if (!host.ready())
      return deny(
        `The call to ${tool} was not run: this agent's approval service is not running (it has not finished starting, or it stopped). Wait for the assignment to start; if this repeats, ask your owner to restart you.`,
      );
    if (signal?.aborted) return deny(withdrawnText(tool));
    const requestId = host.assignment();
    if (requestId === undefined)
      return deny(
        `The call to ${tool} was not run: it needs an owner's approval, but this agent has no active assignment to ask under (it is settling or already settled). Answer in your final message instead.`,
      );
    if (host.grants().includes(tool)) return { allow: true };
    if (this.#busy)
      return deny(
        `The call to ${tool} was not run: another call is already waiting for the owner's approval, and only one can wait at a time. Retry after it is answered.`,
      );
    const settings = host.settings();
    const bytes = utf8Bytes(JSON.stringify(call.input));
    const limit = argsLimitBytes(settings);
    if (bytes > limit)
      return deny(
        `The call to ${tool} was not run: its arguments are ${bytes} bytes, over the ${limit}-byte limit for owner approval (approval.argsMaxBytes, capped by mailbox.payloadLimitBytes), so the owner could not see them all. Split the work into smaller calls, or ask your owner to raise approval.argsMaxBytes.`,
      );
    this.#busy = true;
    try {
      const id = host.newId();
      const waitMs = settings.approval.waitMs;
      const expiresAt = host.now() + waitMs;
      try {
        await host.appendRequest({ id, requestId, toolName: tool, args: call.input, expiresAt });
      } catch (error) {
        return deny(
          `The call to ${tool} was not run: the approval request could not be written (${errorText(error)}). Retry, or report back to your owner with notify_owner.`,
        );
      }
      // A stop or an abort that landed during the write: nothing waits for this request.
      if (!host.ready() || signal?.aborted) {
        host.discardRequest(id);
        return deny(withdrawnText(tool));
      }
      try {
        host.begin({ id, tool, expiresAt }, requestId);
      } catch (error) {
        host.discardRequest(id);
        return deny(
          `The call to ${tool} was not run: the approval request could not be recorded in this agent's state (${errorText(error)}). Retry, or ask your owner to restart you.`,
        );
      }
      host.changed();
      return await new Promise<ApprovalVerdict>((resolve) => {
        const onAbort = () => this.#finish("withdrawn");
        this.#held = {
          id,
          tool,
          requestId,
          waitMs,
          signal,
          onAbort,
          resolve,
          timer: host.setTimeout(() => this.#finish("expired"), waitMs),
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    } finally {
      this.#busy = false;
    }
  }

  /** The one place a hold ends: clears the wait and the state field, then resolves the call. */
  #finish(outcome: Outcome, extra: Extras = {}): void {
    const held = this.#held;
    if (!held) return;
    const host = this.#host;
    this.#held = undefined;
    held.timer.cancel();
    held.signal?.removeEventListener("abort", held.onAbort);
    try {
      host.settle({
        id: held.id,
        tool: held.tool,
        outcome,
        ...(extra.grant !== undefined ? { grant: extra.grant } : {}),
        ...(extra.decidedBy !== undefined ? { decidedBy: extra.decidedBy } : {}),
      });
    } catch (error) {
      host.warn("child-approval: the state could not record the outcome", {
        id: held.id,
        error: errorText(error),
      });
    }
    host.changed();
    if (outcome === "approved") held.resolve({ allow: true });
    else if (outcome === "denied") held.resolve(deny(extra.text ?? "Denied."));
    else if (outcome === "withdrawn") held.resolve(deny(withdrawnText(held.tool)));
    else {
      const seconds = Math.round(held.waitMs / MS_PER_SECOND);
      held.resolve(
        deny(
          `The call to ${held.tool} was not run: the owner did not answer within ${seconds}s (approval.waitMs), so it was denied and the owner was told. Do the work without it, or report back to your owner with notify_owner.`,
        ),
      );
      host
        .notifyOwner(
          `Attention: this agent's call to ${held.tool} (approval ${held.id}) waited ${seconds}s for your decision and was denied with no answer. The agent was not stopped. If you still want it, tell the agent to retry the call and answer it with answer_tool_call.`,
          held.requestId,
        )
        .catch((error: unknown) =>
          host.warn("child-approval: the expiry notice could not be written", {
            id: held.id,
            error: errorText(error),
          }),
        );
    }
  }

  /**
   * Applies an owner's answer delivered by the runtime. `stale` when it does not name the call
   * held now (answered, expired, withdrawn, or from an earlier process): the caller refuses it.
   */
  answer(record: ApprovalAnswerRecord): "applied" | "stale" {
    if (record.decision === "revoke") {
      if (record.toolName === undefined) return "stale";
      this.#host.revoke(record.toolName);
      this.#host.changed();
      return "applied";
    }
    const held = this.#held;
    if (!held || held.id !== record.approvalId || held.requestId !== record.requestId)
      return "stale";
    const by = record.decidedBy;
    if (record.decision === "approve") {
      this.#finish("approved", {
        decidedBy: by,
        ...(record.scope === "run" ? { grant: held.tool } : {}),
      });
    } else {
      const reason = record.reason?.trim() ? record.reason.trim() : "no reason given";
      this.#finish("denied", {
        decidedBy: by,
        text: `The call to ${held.tool} was not run: ${decidedText("denied", by)}: ${reason}. Do not retry the same call; do the work another way, or ask your owner with await_owner if you need it.`,
      });
    }
    return "applied";
  }

  /** The runtime is stopping or an interrupt arrived: end the wait; a late answer will be stale. */
  withdraw(): void {
    this.#finish("withdrawn");
  }
}
