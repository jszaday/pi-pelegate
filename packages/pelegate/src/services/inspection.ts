// The read-only view of agents for the owner's tools: list_agents, inspect_agent,
// read_agent_transcript and read_evidence (design section 2.2, FM-65).
//
// Decisions:
// - `inspect` makes exactly one `terminal.read` per call and no periodic read exists anywhere
//   (FM-65); the screen is cut to `inspect.maxBytes` from the bottom, and `complete: false` from hc
//   is passed on so a partial read is never presented as the whole screen.
// - It refuses a terminal that is not provably the agent's: the `pelegate.run` label must equal
//   the agent's run id (FM-18) and hc's core must be the one the agent was launched under (R17).
// - `listAgents` hides finished agents the way the widget does (core `hidesFinished`) unless
//   `includeFinished` is set, and counts them in `hiddenFinished`.
// - `listAgents` hides disabled definitions, and for a child shows only the definitions it may
//   delegate to; mailbox problems and an unreachable hc are warnings, not failures.
// - Evidence refs are resolved by the evidence store, which also serves `result:<label>#<n>`.

import { CLAUDE_CANNOT_RESUME, resumeAdvice } from "../kinds/resume-advice.ts";
import { parseResultRef } from "../kinds/result-ref.ts";
import type { HcBackend } from "../ports/hc.ts";
import type { AgentState } from "../ports/records.ts";
import type { DefinitionCatalog, DefinitionSummary } from "../ports/definitions.ts";
import type { EvidencePage, EvidenceStore, MailboxStore, SessionReader } from "../ports/store.ts";
import type {
  AgentListing,
  EvidenceReadRequest,
  InspectionService,
  InspectResult,
  ListAgentsOptions,
  Outcome,
  StatusTracker,
  TranscriptResult,
} from "../ports/services.ts";
import { hidesFinished } from "../core/agent-state.ts";
import { isAbortError } from "./shared/abort.ts";
import { ranOnClaude } from "./shared/claude-child.ts";
import type { CommonDeps } from "./shared/deps.ts";
import { isHcError } from "./shared/hc-errors.ts";
import { LABEL_RUN } from "./shared/hc-labels.ts";
import { fail, ok } from "./shared/outcome.ts";
import { findOwnedAgent, listOwnedAgents } from "./shared/owned-agents.ts";
import { traced } from "./shared/trace.ts";
import { tailBytes } from "./screen-excerpt.ts";

/**
 * What the root must pass: CommonDeps plus `hc`, the owner's `store`, `evidence` and `sessions`
 * (the SessionReader), the definition `catalog`, and the `status` tracker (for the merged view).
 */
export interface InspectionDeps extends CommonDeps {
  hc: HcBackend;
  store: Pick<MailboxStore, "scan" | "list" | "hasClaudeFiles">;
  evidence: EvidenceStore;
  sessions: SessionReader;
  catalog: DefinitionCatalog;
  status: Pick<StatusTracker, "all" | "status" | "refresh" | "snapshot">;
  /** A Claude Code owner's: ids of the texts cut from its notices, which no record names (#487). */
  holdsWholeText?(id: string): boolean;
}

export class AgentInspectionService implements InspectionService {
  readonly #d: InspectionDeps;

  constructor(deps: InspectionDeps) {
    this.#d = deps;
  }

  listAgents(signal?: AbortSignal, options?: ListAgentsOptions): Promise<Outcome<AgentListing>> {
    return traced(this.#d, "inspection", "listAgents", () => this.#list(signal, options));
  }

  inspect(label: string, signal?: AbortSignal): Promise<Outcome<InspectResult>> {
    return traced(this.#d, "inspection", "inspect", () => this.#inspect(label, signal), { label });
  }

  transcript(label: string, signal?: AbortSignal): Promise<Outcome<TranscriptResult>> {
    return traced(this.#d, "inspection", "transcript", () => this.#transcript(label, signal), {
      label,
    });
  }

  readEvidence(request: EvidenceReadRequest, signal?: AbortSignal): Promise<Outcome<EvidencePage>> {
    return traced(this.#d, "inspection", "readEvidence", () => this.#readEvidence(request, signal));
  }

  // -- list_agents ----------------------------------------------------------------------------

  async #list(signal?: AbortSignal, options?: ListAgentsOptions): Promise<Outcome<AgentListing>> {
    const { status, catalog, identity, settings, store } = this.#d;
    const warnings: string[] = [];
    try {
      await status.refresh(signal);
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) return aborted("list_agents");
      warnings.push(
        `Agent states could not be refreshed (${describe(error)}); the list may be out of date. Retry list_agents once hc is reachable.`,
      );
    }
    if (status.snapshot().unavailable)
      warnings.push(
        "hc is unreachable, so liveness and activity show as unknown. Start hc (`hc server start`) and call list_agents again.",
      );
    for (const issue of listOwnedAgents(store, identity).issues)
      warnings.push(`${issue.message} The agent in that mailbox is not listed.`);

    let definitions: DefinitionSummary[] = [];
    const startsNone = identity.child?.allowedDefinitions.length === 0;
    try {
      const listing = await catalog.list(identity.cwd, signal);
      warnings.push(...listing.warnings);
      const allowed = identity.child?.allowedDefinitions;
      definitions = listing.definitions
        .filter((d) => d.frontmatter.enabled !== false)
        .filter((d) => allowed === undefined || allowed.includes(d.name))
        .map((d) => ({
          name: d.name,
          ...(d.frontmatter.description !== undefined
            ? { description: d.frontmatter.description }
            : {}),
          origin: d.origin,
          enabled: true,
          harness: d.frontmatter.harness,
          ...(d.frontmatter.harness === "any"
            ? {
                defaultHarness: settings.delegation.defaultHarness,
                runsOn: d.runsOn ?? [],
              }
            : {}),
          ...(d.frontmatter.model !== undefined ? { model: d.frontmatter.model } : {}),
        }));
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) return aborted("list_agents");
      warnings.push(
        `Agent definitions could not be read (${describe(error)}); the definition list is empty. Check the definition directories and retry.`,
      );
    }
    // Finished agents (result consumed by the owner) are hidden like in the widget, unless asked.
    const all = status.all();
    const now = this.#d.clock.now();
    const agents = options?.includeFinished
      ? all
      : all.filter((a) => !hidesFinished(a, now, settings.ui));
    return ok({
      agents,
      ...(startsNone ? { startsNone } : {}),
      ...(agents.length < all.length ? { hiddenFinished: all.length - agents.length } : {}),
      definitions,
      ...(settings.delegation.allowAgentModelOverrides
        ? { models: [...settings.delegation.allowedAgentModels] }
        : {}),
      warnings,
    });
  }

  // -- inspect_agent --------------------------------------------------------------------------

  async #inspect(label: string, signal?: AbortSignal): Promise<Outcome<InspectResult>> {
    const { hc, store, identity, status, settings } = this.#d;
    const found = findOwnedAgent(store, identity, label);
    if (!found.ok) return found;
    const { state } = found.value;
    // Only a pi agent has a transcript read_agent_transcript can read.
    const claude = ranOnClaude(store, found.value.mailbox, state);
    const merged = status.status(label);
    const terminalId = merged?.terminalId ?? state.terminalId;
    if (terminalId === undefined)
      return fail(
        "not_live",
        `Agent "${label}" has no terminal recorded; it may still be starting or it never started.`,
        claude
          ? "Call list_agents to see its state, or read_evidence with its result ref if it reported one."
          : `Call list_agents to see its state, or read_agent_transcript "${label}" for what it did.`,
        { label },
      );
    try {
      if (state.coreId !== undefined) {
        const core = (await hc.serverStatus(signal)).core.id;
        if (core !== state.coreId)
          return fail(
            "hc_unavailable",
            `Agent "${label}" was launched under hc core ${state.coreId} but hc is now core ${core}, so terminal ${terminalId} is not its terminal and was not read.`,
            `Reconnect to the original core (check HC_SOCKET and HC_SESSION), or ${claude ? "read what it reported with read_evidence and its result ref" : "use read_agent_transcript"}.`,
            { label, terminalId },
          );
      }
      const terminal = await hc.get(terminalId, signal);
      if (terminal === undefined)
        return fail(
          "not_live",
          `Terminal ${terminalId} of agent "${label}" no longer exists in hc.`,
          resumeAdvice(
            claude,
            `Use read_agent_transcript "${label}" for what it did, or resume_agent to continue its session.`,
            `Read what it reported with read_evidence and its result ref. ${CLAUDE_CANNOT_RESUME}`,
          ),
          { label, terminalId },
        );
      const run = terminal.labels[LABEL_RUN];
      if (run !== state.runId)
        return fail(
          "not_live",
          `Terminal ${terminalId} now carries ${LABEL_RUN}=${run ?? "(none)"}, not this agent's run ${state.runId}, so it was not read.`,
          `${claude ? "Use read_evidence with its result ref for what it reported" : `Use read_agent_transcript "${label}"`}, or stop_agent "${label}" to clear the stale record.`,
          { label, terminalId },
        );
      const read = await hc.read(terminalId, { lines: settings.inspect.lines }, signal);
      const cut = tailBytes(read.text, settings.inspect.maxBytes);
      const approval = this.#heldApproval(found.value.mailbox, state);
      return ok({
        label,
        ...(approval !== undefined ? { approval } : {}),
        ...((state.approvalGrants?.length ?? 0) > 0
          ? { approvalGrants: state.approvalGrants! }
          : {}),
        terminalId,
        harness: claude ? "claude" : "pi",
        liveness: merged?.liveness ?? (terminal.state === "live" ? "live" : "finished"),
        activity: merged?.activity ?? terminal.status?.state ?? "unknown",
        screen: cut.text,
        complete: read.complete,
        truncated: cut.truncated || !read.complete,
        ...(merged?.usage !== undefined ? { usage: merged.usage } : {}),
        ...(merged?.treeUsage !== undefined ? { treeUsage: merged.treeUsage } : {}),
        ...(terminal.foreground
          ? {
              foreground: {
                pid: terminal.foreground.pid,
                name: terminal.foreground.name,
                argv: terminal.foreground.argv,
              },
            }
          : {}),
      });
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) return aborted("inspect_agent");
      if (isHcError(error)) {
        if (error.kind === "not_found" || error.kind === "finished")
          return fail(
            "not_live",
            `Terminal ${terminalId} of agent "${label}" is gone (${error.message}).`,
            claude
              ? "Read what it reported with read_evidence and its result ref."
              : `Use read_agent_transcript "${label}" for what it did.`,
            { label, terminalId },
          );
        return hcFailure(error, "inspect_agent");
      }
      throw error;
    }
  }

  /** The held call with its arguments in full (from its request record), or undefined. */
  #heldApproval(
    mailbox: Parameters<Pick<MailboxStore, "list">["list"]>[0],
    state: AgentState,
  ): InspectResult["approval"] {
    const pending = state.pendingApproval;
    if (!pending) return undefined;
    const asked = this.#d.store
      .list(mailbox, ["approvalRequest"])
      .find((stored) => stored.record.id === pending.id);
    if (!asked) return { ...pending, args: {} };
    const { args, onBehalfOf } = asked.record;
    return { ...pending, args, ...(onBehalfOf !== undefined ? { onBehalfOf } : {}) };
  }

  // -- read_agent_transcript ------------------------------------------------------------------

  async #transcript(label: string, signal?: AbortSignal): Promise<Outcome<TranscriptResult>> {
    const { sessions, store, identity } = this.#d;
    const found = findOwnedAgent(store, identity, label);
    if (!found.ok) return found;
    const { state } = found.value;
    try {
      const info = await sessions.locate(
        state.piSessionFile !== undefined
          ? { path: state.piSessionFile }
          : { sessionId: state.piSessionId },
        signal,
      );
      if (info === undefined && ranOnClaude(store, found.value.mailbox, state))
        return fail(
          "not_found",
          `Agent "${label}" runs on Claude Code, and pelegate does not read Claude Code transcripts.`,
          "Read what it reported with read_evidence and the result ref from its result notice, or use inspect_agent while it is running.",
          { label },
        );
      if (info === undefined)
        return fail(
          "not_found",
          `Agent "${label}" has no readable session file${state.piSessionFile ? ` at ${state.piSessionFile}` : " yet"}.`,
          "Wait until the agent has started working, or check list_agents for its state.",
          { label },
        );
      const transcript = await sessions.read(info.path, signal);
      return ok({
        label,
        sessionFile: info.path,
        entries: transcript.entries,
        truncated: transcript.truncated,
      });
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) return aborted("read_agent_transcript");
      return fail(
        "io",
        `The session of agent "${label}" could not be read (${describe(error)}).`,
        "Check that the session file is intact and readable, then retry.",
        { label },
      );
    }
  }

  /** Evidence ids attached to any record of this owner's agents. */
  #referenced(): Set<string> {
    const { store, identity } = this.#d;
    const ids = new Set<string>();
    for (const { mailbox } of listOwnedAgents(store, identity).entries) {
      for (const { record } of store.list(mailbox, [
        "request",
        "steer",
        "interrupt",
        "reply",
        "ask",
        "ownerMessage",
        "result",
      ])) {
        for (const a of record.attachments ?? []) if (a.type === "file") ids.add(a.evidenceId);
      }
    }
    return ids;
  }

  // -- read_evidence --------------------------------------------------------------------------

  async #readEvidence(
    request: EvidenceReadRequest,
    signal?: AbortSignal,
  ): Promise<Outcome<EvidencePage>> {
    const { evidence } = this.#d;
    const { ref, ...page } = request;
    if (typeof ref !== "string" || ref.trim() === "")
      return fail(
        "invalid_request",
        "read_evidence needs a reference, and none was given.",
        "Pass `result:<label>#<n>` or the evidence id of an attachment.",
      );
    try {
      // Only evidence this owner's mailboxes name, one of its own results, or the whole of a text it
      // was sent cut: an id guessed or taken from elsewhere is not readable here.
      const cut = this.#d.holdsWholeText?.(ref) === true;
      if (!cut && !parseResultRef(ref) && !this.#referenced().has(ref))
        return fail(
          "not_found",
          `No evidence matches ${JSON.stringify(ref)} among the attachments of this session's agents.${
            this.#d.holdsWholeText
              ? " Nor is it a text you were sent cut that is still on record; cleanup removes those once they are older than mailbox.retentionMs."
              : ""
          }`,
          "Use the evidence id from an attachment you received, or `result:<label>#<n>`.",
          { ref },
        );
      if ((await evidence.get(ref)) === undefined) {
        // A snapshot an owned record names but the store no longer holds was collected: by the
        // retention sweep, or trimmed to fit the evidence.totalMaxBytes cap. Say so rather than
        // "never existed". (A `result:` ref is not a snapshot.)
        if (cut)
          return fail(
            "not_found",
            `Evidence ${JSON.stringify(ref)} held the whole of a text you were sent cut, but its snapshot is gone: cleanup removed it, which it does once a snapshot no record names is older than mailbox.retentionMs.`,
            "Inspect the agent or ask the sender to send it again; to keep such texts longer, raise mailbox.retentionMs.",
            { ref },
          );
        if (!parseResultRef(ref))
          return fail(
            "not_found",
            `Evidence ${JSON.stringify(ref)} is named by an attachment but its snapshot is gone: cleanup removed it, most likely to keep the total under the evidence.totalMaxBytes cap (or because it outlived mailbox.retentionMs).`,
            "Ask the sender to attach the file again; to keep more snapshots, raise evidence.totalMaxBytes.",
            { ref },
          );
        return fail(
          "not_found",
          `No evidence matches ${JSON.stringify(ref)}; it may have been collected or never existed.`,
          "Ask the sender to attach it again, or check the reference spelling (`result:<label>#<n>` or an evidence id).",
          { ref },
        );
      }
      return ok(await evidence.readPage(ref, page, signal));
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) return aborted("read_evidence");
      const message = describe(error);
      if (/^(limit|offset|byteOffset)\b/.test(message))
        return fail("invalid_request", message, "Fix that parameter and retry.", { ref });
      return fail(
        "io",
        `Evidence ${JSON.stringify(ref)} could not be read: ${message}`,
        "Retry; if it keeps failing, ask the sender to attach the file again.",
        { ref },
      );
    }
  }
}

function aborted(operation: string): Outcome<never> {
  return fail(
    "aborted",
    `${operation} was cancelled before it finished.`,
    "Nothing was changed; call it again if you still need the result.",
  );
}

function hcFailure(error: unknown, operation: string): Outcome<never> {
  return fail(
    "hc_unavailable",
    `${operation} could not reach hc (${describe(error)}).`,
    "Check that hc is running (`hc server start`) and retry; read_agent_transcript works without it.",
    isHcError(error) ? { kind: error.kind } : undefined,
  );
}

function describe(error: unknown): string {
  if (isHcError(error)) return `${error.kind}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

// TODO(#39) P3: mailbox warnings in list_agents include unreadable mailboxes of other
// owners in the scope, because an unreadable state.json cannot be attributed to an owner.
