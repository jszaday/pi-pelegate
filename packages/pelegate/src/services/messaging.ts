// MessagingService: owner-to-child steer, interrupt and reply, plus the lifecycle of the owner-side
// watcher that delivers child-to-owner records (owner-watcher.ts).
//
// Decisions:
// - A tool result says the record was written, with its id, never that it was delivered (FM-06):
//   the child injects it when it next reads its mailbox.
// - Steering, interrupting and replying are accepted in every non-terminal lifecycle state
//   (starting, accepted, running, awaiting-owner; FM-33) as long as the agent has an active
//   request, because every record names the request it applies to. `settled` and `exited` agents
//   answer `not_live` with the way to continue them.
// - `interrupt` writes the record first, then calls `terminal.interrupt` (design section 4.5), so
//   the child already finds its bookkeeping record when Esc lands. The hc call is skipped, not
//   failed, when the terminal is gone; it is refused when the terminal is provably not this
//   agent's (another run label or another hc core), because Esc must never reach a stranger.

import type { HcBackend, HcInterruptResult } from "../ports/hc.ts";
import type {
  AgentState,
  ApprovalAnswerRecord,
  Attachment,
  InterruptRecord,
  ReplyRecord,
  SteerRecord,
} from "../ports/records.ts";
import type { Notifier } from "../ports/runtime.ts";
import type {
  AgentMessageRequest,
  AnswerToolCallRequest,
  ApprovalReceipt,
  InterruptReceipt,
  MessageReceipt,
  MessagingService,
  Outcome,
} from "../ports/services.ts";
import type { EvidenceStore, MailboxEntry, MailboxStore } from "../ports/store.ts";
import type { MessageHeading } from "../core/message-prep.ts";
import type { AnyKindDef } from "../kinds/contract.ts";
import { isAbortError } from "./shared/abort.ts";
import type { CommonDeps } from "./shared/deps.ts";
import { isHcError, isHcErrorKind } from "./shared/hc-errors.ts";
import { LABEL_RUN } from "./shared/hc-labels.ts";
import { prepareAttachments, type AttachmentOptions } from "./shared/attachments.ts";
import { findOwnedAgent } from "./shared/owned-agents.ts";
import { fail, ok } from "./shared/outcome.ts";
import { traced } from "./shared/trace.ts";
import { OwnerWatcher, type OwnerWatcherDeps, type OwnerWatcherJournal } from "./owner-watcher.ts";
import type { JournalShadow } from "../ports/journal-shadow.ts";

/** Owner messages may cite any agent's result in scope, store embedded files inline, and fail on abort. */
const OWNER_ATTACHMENTS: AttachmentOptions = {
  results: "scope",
  embedded: "inline",
  abort: "fail",
};

/**
 * Everything the composition root passes:
 * - `store`, `evidence`: the mailbox and evidence stores.
 * - `hc`: only `hello`, `get` and `interrupt` are used.
 * - `notifier`: where child-to-owner notices go; the root passes the CoalescingNotifier wrapped
 *   around the pi notifier (owner-notices.ts).
 * - `kinds`: optional kind registry for the watcher (default: the shipped KINDS).
 * - `claimDelivery`: optional cross-process delivery lock for the watcher.
 */
interface MessagingCommonDeps extends CommonDeps {
  store: MailboxStore;
  evidence: EvidenceStore;
  hc: Pick<HcBackend, "hello" | "get" | "interrupt">;
  notifier: Notifier;
  kinds?: readonly AnyKindDef[];
  /** Cross-process delivery lock for the watcher (see OwnerWatcherDeps); the owner root passes it. */
  claimDelivery?: OwnerWatcherDeps["claimDelivery"];
  /** Called after the owner watcher saved a processed mark; the owner root passes the status refresh. */
  onMarked?: OwnerWatcherDeps["onMarked"];
}

/**
 * The watcher's scan path with an optional shadow, or its journal path, never both (see
 * OwnerWatcherDeps): the owner side passes the shadow in shadow mode and the journal path in
 * journal mode (#281).
 */
export type MessagingDeps = MessagingCommonDeps &
  ({ shadow?: JournalShadow; journal?: never } | { shadow?: never; journal: OwnerWatcherJournal });

type OwnerToChildKind = "steer" | "interrupt" | "reply";

const HEADINGS: Record<OwnerToChildKind, MessageHeading> = {
  steer: "Steer",
  interrupt: "Interrupt",
  reply: "Reply",
};

const LIVE_STATES: readonly AgentState["lifecycle"][] = [
  "starting",
  "accepted",
  "running",
  "awaiting-owner",
];

interface Written {
  entry: MailboxEntry;
  record: SteerRecord | InterruptRecord | ReplyRecord;
  attachments: Attachment[];
}

export class MessagingServiceImpl implements MessagingService {
  readonly #deps: MessagingDeps;
  readonly #watcher: OwnerWatcher;

  constructor(deps: MessagingDeps) {
    this.#deps = deps;
    this.#watcher = new OwnerWatcher(deps);
  }

  start(signal?: AbortSignal): Promise<void> {
    return this.#watcher.start(signal);
  }

  stop(): Promise<void> {
    return this.#watcher.stop();
  }

  steer(request: AgentMessageRequest, signal?: AbortSignal): Promise<Outcome<MessageReceipt>> {
    return traced(
      this.#deps,
      "messaging",
      "steer",
      async () => {
        const written = await this.#write("steer", request, signal);
        return written.ok ? ok(receipt(written.value)) : written;
      },
      { label: request.agent },
    );
  }

  interrupt(
    request: AgentMessageRequest,
    signal?: AbortSignal,
  ): Promise<Outcome<InterruptReceipt>> {
    return traced(
      this.#deps,
      "messaging",
      "interrupt",
      async () => {
        const written = await this.#write("interrupt", request, signal);
        if (!written.ok) return written;
        const hc = await this.#interruptTerminal(written.value, signal);
        if (!hc.ok) return hc;
        return ok({
          ...receipt(written.value),
          ...(hc.value ? { hc: hc.value } : {}),
        });
      },
      { label: request.agent },
    );
  }

  reply(request: AgentMessageRequest, signal?: AbortSignal): Promise<Outcome<MessageReceipt>> {
    return traced(
      this.#deps,
      "messaging",
      "reply",
      async () => {
        const written = await this.#write("reply", request, signal);
        return written.ok ? ok(receipt(written.value)) : written;
      },
      { label: request.agent },
    );
  }

  answerToolCall(
    request: AnswerToolCallRequest,
    signal?: AbortSignal,
  ): Promise<Outcome<ApprovalReceipt>> {
    return traced(
      this.#deps,
      "messaging",
      "answerToolCall",
      async () => this.#answerToolCall(request, signal),
      { label: request.agent },
    );
  }

  /**
   * The decision on a held tool call, or the withdrawal of a run-scoped grant (#235). Every refusal
   * says why the call is not pending: first settle wins, and the child refuses a late record too.
   */
  async #answerToolCall(
    request: AnswerToolCallRequest,
    signal: AbortSignal | undefined,
  ): Promise<Outcome<ApprovalReceipt>> {
    const { store, identity, ids, clock } = this.#deps;
    const found = findOwnedAgent(store, identity, request.agent);
    if (!found.ok) return found;
    const entry = found.value;
    const state = entry.state;
    const label = state.label;
    if (!LIVE_STATES.includes(state.lifecycle) || state.activeRequestId === undefined)
      return fail(
        "not_live",
        `Agent "${label}" is ${state.lifecycle} with no active request, so it holds no tool call for approval and keeps no grants.`,
        state.lifecycle === "exited"
          ? "Continue its work with resume_agent, or start a new agent with delegate_agent."
          : "It finished its request; nothing is waiting for an answer.",
        { label, lifecycle: state.lifecycle },
      );
    const requestId = state.activeRequestId;
    const { decision } = request;
    let tool: string;
    let approvalId: string | undefined;
    if (decision === "revoke") {
      if (request.approvalId !== undefined || request.scope !== undefined)
        return fail(
          "invalid_request",
          "revoke names a tool, not an approval id, and takes no scope.",
          "Call answer_tool_call with decision revoke and tool, and without approvalId and scope.",
          { label },
        );
      if (request.tool === undefined || request.tool.trim() === "")
        return fail(
          "invalid_request",
          "revoke needs the name of the tool whose run-scoped grant to withdraw.",
          "Pass tool; inspect_agent lists the agent's grants.",
          { label },
        );
      tool = request.tool.trim();
      const grants = state.approvalGrants ?? [];
      if (!grants.includes(tool))
        return fail(
          "no_pending_approval",
          `Agent "${label}" has no run-scoped grant for ${tool} (grants: ${grants.length > 0 ? grants.join(", ") : "none"}), so there is nothing to revoke.`,
          "Check inspect_agent for the agent's grants.",
          { label, tool },
        );
    } else {
      if (request.approvalId === undefined || request.approvalId.trim() === "")
        return fail(
          "invalid_request",
          `${decision} needs the approval id from the approval notice.`,
          "Pass approvalId; list_agents and inspect_agent show the one that is waiting.",
          { label },
        );
      if (request.tool !== undefined)
        return fail(
          "invalid_request",
          `${decision} names a call by approvalId; tool is only for revoke.`,
          "Call it again without tool.",
          { label },
        );
      if (decision === "deny" && request.scope !== undefined)
        return fail(
          "invalid_request",
          "scope applies to approve only: a denial covers this call alone.",
          "Call it again without scope.",
          { label },
        );
      approvalId = request.approvalId.trim();
      const refusal = this.#notPending(entry, approvalId, clock.now());
      if (refusal) return refusal;
      const asked = store
        .list(entry.mailbox, ["approvalRequest"])
        .find((stored) => stored.record.id === approvalId);
      tool = asked!.record.toolName;
    }
    if (signal?.aborted)
      return fail(
        "aborted",
        `Answering the tool call of "${label}" was aborted before anything was written.`,
        "Retry the call.",
      );
    const decidedBy = identity.sessionId;
    const record: ApprovalAnswerRecord = {
      version: 1,
      id: ids.uuid(),
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      scopeId: state.scopeId,
      label,
      ...(state.terminalId !== undefined ? { terminalId: state.terminalId } : {}),
      createdAt: clock.now(),
      kind: "approvalAnswer",
      requestId,
      decision,
      ...(approvalId !== undefined ? { approvalId } : { toolName: tool }),
      ...(request.reason !== undefined && request.reason.trim() !== ""
        ? { reason: request.reason.trim() }
        : {}),
      ...(decision === "approve" ? { scope: request.scope ?? "once" } : {}),
      decidedBy,
    };
    try {
      await store.append(entry.mailbox, "approvalAnswer", record);
    } catch (error) {
      return writeFailure("answer", label, error);
    }
    return ok({
      label,
      recordId: record.id,
      requestId,
      decision,
      tool,
      ...(approvalId !== undefined ? { approvalId } : {}),
      ...(record.scope !== undefined ? { scope: record.scope } : {}),
      decidedBy,
    });
  }

  /** The refusal naming why `approvalId` is not waiting for an answer, or undefined when it is. */
  #notPending(entry: MailboxEntry, approvalId: string, now: number): Outcome<never> | undefined {
    const { store } = this.#deps;
    const { state } = entry;
    const label = state.label;
    const refuse = (message: string, action: string) =>
      fail("no_pending_approval", message, action, { label, approvalId });
    let asked;
    let answers;
    try {
      asked = store
        .list(entry.mailbox, ["approvalRequest"])
        .find((stored) => stored.record.id === approvalId);
      answers = store.list(entry.mailbox, ["approvalAnswer"]);
    } catch (error) {
      return fail(
        "io",
        `Agent "${label}"'s approval records could not be read: ${errorText(error)}`,
        "Fix or remove the mailbox file named above, then retry.",
        { label },
      );
    }
    if (!asked)
      return refuse(
        `Agent "${label}" has no approval request ${approvalId}.`,
        "Use the approval id from its notice; list_agents shows the one waiting now.",
      );
    const answered = answers.find((stored) => stored.record.approvalId === approvalId);
    if (answered) {
      const by = answered.record.decidedBy;
      return refuse(
        `Approval ${approvalId} of agent "${label}" was already answered (${answered.record.decision} by owner agent ${by}); a call settles once, and the first answer wins.`,
        "Nothing more to do; inspect_agent shows what the agent holds now.",
      );
    }
    if (state.pendingApproval?.id !== approvalId) {
      const last = state.lastApproval;
      const how =
        last !== undefined && last.id === approvalId
          ? `it already ended: ${last.outcome}`
          : "it is not the call the agent holds now";
      return refuse(
        `Approval ${approvalId} of agent "${label}" is no longer pending (${how}), so the answer was not sent.`,
        state.pendingApproval !== undefined
          ? `The agent waits on approval ${state.pendingApproval.id} (${state.pendingApproval.tool}); answer that one.`
          : "If the agent still needs the tool it will call it again and ask anew.",
      );
    }
    if (now >= state.pendingApproval.expiresAt)
      return refuse(
        `Approval ${approvalId} of agent "${label}" expired at its deadline, so the agent is denying the call, and the answer was not sent.`,
        "If you still want the call, tell the agent to retry it; it will ask anew.",
      );
    return undefined;
  }

  async #write(
    kind: OwnerToChildKind,
    request: AgentMessageRequest,
    signal: AbortSignal | undefined,
  ): Promise<Outcome<Written>> {
    const { store, identity, ids, clock } = this.#deps;
    const found = findOwnedAgent(store, identity, request.agent);
    if (!found.ok) return found;
    const entry = found.value;
    const state = entry.state;
    const verb = kind === "reply" ? "answer" : kind;

    if (!LIVE_STATES.includes(state.lifecycle)) {
      return fail(
        "not_live",
        `Agent "${state.label}" is ${state.lifecycle}, so it cannot ${verb} a message: it has no active request.`,
        state.lifecycle === "exited"
          ? `Continue its work with resume_agent (use its last result ref or session), or start a new agent with delegate_agent.`
          : `It finished its request. Continue it with resume_agent (use its last result ref), or start a new agent with delegate_agent.`,
        { label: state.label, lifecycle: state.lifecycle },
      );
    }
    const activeRequestId = state.activeRequestId;
    if (activeRequestId === undefined) {
      return fail(
        "not_live",
        `Agent "${state.label}" is ${state.lifecycle} but has no active request yet, so there is nothing to ${verb}.`,
        "Wait until it has accepted its task (list_agents shows the state), then retry.",
        { label: state.label, lifecycle: state.lifecycle },
      );
    }

    let askId: string | undefined;
    let requestId = activeRequestId;
    if (kind === "reply") {
      askId = state.pendingAskId;
      if (askId === undefined) {
        return fail(
          "no_pending_ask",
          `Agent "${state.label}" has no pending question to reply to.`,
          "Use steer_agent to send it new direction, or wait for its next question.",
          { label: state.label },
        );
      }
      // The ask names the request it was raised under; prefer it over the state's active request.
      try {
        const ask = store.list(entry.mailbox, ["ask"]).find((stored) => stored.record.id === askId);
        if (ask) requestId = ask.record.requestId;
      } catch (error) {
        return fail(
          "io",
          `Agent "${state.label}"'s pending question could not be read: ${errorText(error)}`,
          "Fix or remove the mailbox file named above, then retry.",
          { label: state.label },
        );
      }
    }

    const built = await prepareAttachments(
      this.#deps,
      OWNER_ATTACHMENTS,
      HEADINGS[kind],
      request.message,
      request.files ?? [],
      this.#deps.identity.cwd,
      signal,
    );
    if (!built.ok) return built;
    if (signal?.aborted) {
      return fail(
        "aborted",
        `Sending the ${kind} to "${state.label}" was aborted before anything was written.`,
        "Retry the call.",
      );
    }

    const base = {
      version: 1 as const,
      id: ids.uuid(),
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      scopeId: state.scopeId,
      label: state.label,
      ...(state.terminalId !== undefined ? { terminalId: state.terminalId } : {}),
      createdAt: clock.now(),
      requestId,
      text: built.value.text,
      ...(built.value.attachments.length > 0 ? { attachments: built.value.attachments } : {}),
    };
    const record = (
      kind === "reply" ? { ...base, kind, askId: askId! } : { ...base, kind }
    ) as Written["record"];
    try {
      await store.append(entry.mailbox, kind, record as never);
    } catch (error) {
      return writeFailure(kind, state.label, error);
    }
    return ok({ entry, record, attachments: built.value.attachments });
  }

  async #interruptTerminal(
    written: Written,
    signal: AbortSignal | undefined,
  ): Promise<Outcome<HcInterruptResult | undefined>> {
    const { hc } = this.#deps;
    const { state } = written.entry;
    const terminal = state.terminalId;
    if (terminal === undefined) return ok(undefined);
    const wrote = `The interrupt record ${written.record.id} was written to "${state.label}"'s mailbox`;
    try {
      if (state.coreId !== undefined) {
        const hello = await hc.hello(signal);
        if (hello.core.id !== state.coreId) {
          return fail(
            "not_live",
            `${wrote}, but terminal ${terminal} was launched under hc core ${state.coreId} and the connected core is ${hello.core.id}, so no interrupt key was sent.`,
            "Reconnect to the original core, or stop the agent there; the child still reads the record if it is running.",
            { label: state.label, recordId: written.record.id },
          );
        }
      }
      const current = await hc.get(terminal, signal);
      // A gone terminal has nothing to interrupt; the record stays for the child's bookkeeping.
      if (current === undefined || current.state !== "live") return ok(undefined);
      if (current.labels[LABEL_RUN] !== state.runId) {
        return fail(
          "not_live",
          `${wrote}, but terminal ${terminal} no longer carries this run's ${LABEL_RUN} label, so no interrupt key was sent.`,
          "Check the agent with list_agents or inspect_agent; its terminal id was probably reused.",
          { label: state.label, recordId: written.record.id },
        );
      }
      return ok(await hc.interrupt(terminal, {}, signal));
    } catch (error) {
      if (isHcErrorKind(error, "not_found", "finished")) return ok(undefined);
      if (isAbortError(error) || signal?.aborted) {
        return fail(
          "aborted",
          `${wrote}, but the call was aborted before terminal.interrupt finished.`,
          "Check the agent with list_agents; send interrupt_agent again if it is still working.",
          { label: state.label, recordId: written.record.id },
        );
      }
      if (isHcError(error)) {
        return fail(
          "hc_unavailable",
          `${wrote}, but terminal.interrupt on ${terminal} failed (${error.kind}: ${error.message}).`,
          "Start or reconnect herdr-core (hc server start), then send interrupt_agent again.",
          { label: state.label, recordId: written.record.id },
        );
      }
      throw error;
    }
  }
}

function receipt(written: Written): MessageReceipt {
  return {
    label: written.entry.state.label,
    recordId: written.record.id,
    requestId: written.record.requestId,
    attachments: written.attachments,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeFailure(
  kind: OwnerToChildKind | "answer",
  label: string,
  error: unknown,
): Outcome<never> {
  const code = (error as { code?: unknown } | undefined)?.code;
  const text = errorText(error);
  if (code === "RECORD_TOO_LARGE") {
    return fail(
      "too_large",
      `The ${kind} for "${label}" is over a mailbox size limit: ${text}`,
      "Shorten the message or send fewer or smaller files, or ask the user to raise the mailbox limits in the pelegate settings.",
      { label },
    );
  }
  if (code === "RECORD_INVALID") {
    return fail(
      "invalid_request",
      `The ${kind} for "${label}" was rejected by the mailbox: ${text}`,
      "Check the message text and files, then retry.",
      { label },
    );
  }
  return fail(
    "io",
    `Nothing was written: the ${kind} for "${label}" could not be stored: ${text}`,
    "Check the mailbox directory is writable (and not locked by another process), then retry.",
    { label },
  );
}
