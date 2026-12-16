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
  Attachment,
  InterruptRecord,
  ReplyRecord,
  SteerRecord,
} from "../ports/records.ts";
import type { Notifier } from "../ports/runtime.ts";
import type {
  AgentMessageRequest,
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
import { OwnerWatcher, type OwnerWatcherDeps } from "./owner-watcher.ts";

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
export interface MessagingDeps extends CommonDeps {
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

function writeFailure(kind: OwnerToChildKind, label: string, error: unknown): Outcome<never> {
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
