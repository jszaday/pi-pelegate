// Owner-facing attention texts (kind "attention"). Pure builders: they hold the wording, not the
// schedule. Every text is wrapped in the sender envelope (R14) because several carry child
// output, and ends by saying what the owner may do next. Nothing here suggests an automatic kill.

import type { HealthCondition } from "../core/health.ts";
import type { OwnerNotice } from "../ports/runtime.ts";
import type { InterruptRecovery } from "../ports/services.ts";
import { envelope } from "./shared/envelope.ts";
import { fenceScreen } from "./screen-excerpt.ts";

const MS_PER_SECOND = 1000; // pelegate-protocol: unit conversion for display
const SECONDS_PER_MINUTE = 60; // pelegate-protocol: unit conversion for display

export function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / MS_PER_SECOND);
  return `${Math.floor(seconds / SECONDS_PER_MINUTE)}m ${seconds % SECONDS_PER_MINUTE}s`;
}

/** `label` undefined means the notice concerns several agents and comes from pelegate itself. */
function notice(
  label: string | undefined,
  reason: string,
  lines: string[],
  details: Record<string, unknown>,
  wake = true,
): OwnerNotice {
  return {
    kind: "attention",
    ...(label !== undefined ? { from: label } : {}),
    wake,
    content: envelope({
      from: label === undefined ? { role: "pelegate" } : { role: "child", label },
      kind: "attention",
      body: lines.join("\n"),
    }),
    details: { reason, ...(label !== undefined ? { label } : {}), ...details },
  };
}

const NEXT = (nextMs: number) =>
  Number.isFinite(nextMs)
    ? `Next reminder if unresolved: ~${formatDuration(nextMs)}`
    : "This is the last reminder for this condition (health.attentionMaxAlerts); it is still unresolved. list_agents keeps showing this agent's current state.";

export interface HealthNoticeInput {
  label: string;
  runId: string;
  requestId?: string;
  condition: HealthCondition;
  pendingMs: number;
  nextMs: number;
  recovery?: InterruptRecovery;
  /** Kind of the unacknowledged record, for `handoff`. */
  recordKind?: string;
  /** The agent runs on Claude Code (absent: pi). */
  claude?: boolean;
  /** For `handoff`: the child has recent activity, so it is busy, not stuck. */
  busy?: boolean;
}

export function healthNotice(input: HealthNoticeInput): OwnerNotice {
  const { label } = input;
  const request = input.requestId === undefined ? [] : [`Request: ${input.requestId}`];
  const details = {
    runId: input.runId,
    requestId: input.requestId,
    condition: input.condition,
    pendingMs: input.pendingMs,
    // The last alert of an episode has no next reminder; Infinity would be stored as null.
    ...(Number.isFinite(input.nextMs) ? { nextReminderMs: input.nextMs } : {}),
  };
  switch (input.condition) {
    case "interrupt":
      return notice(
        label,
        "interrupt",
        [
          `Agent ${label} needs interruption recovery attention.`,
          ...request,
          `Phase: ${input.recovery?.phase ?? "unknown"}, pending for ${formatDuration(input.pendingMs)}.`,
          ...(input.recovery?.diagnostic ? [input.recovery.diagnostic] : []),
          NEXT(input.nextMs),
          "",
          "Acknowledgement of an interrupt does not prove the agent settled or continued. Use list_agents to review its state; use stop_agent only to abandon the assignment.",
        ],
        details,
      );
    case "handoff":
      return notice(
        label,
        "handoff",
        [
          `Agent ${label} has not acknowledged a ${input.recordKind ?? "message"} record sent ${formatDuration(input.pendingMs)} ago.`,
          ...request,
          ...(input.busy
            ? ["The agent is busy, not stuck: it has not read the record yet."]
            : ["The agent has made no recent progress, so the record may not be read on its own."]),
          NEXT(input.nextMs),
          "",
          "Do not resend it: the record is still stored and will be delivered when the agent reads it. Use inspect_agent if you need to see why it is not responding.",
          "To reach the agent sooner: steer_agent with the answer in its text cancels nothing and is read at the agent's next steering boundary; interrupt_agent cancels the current operation (a running tool call or a half-written reply is lost; it may leave partial side effects) and delivers your text at once.",
          ...(input.recordKind === "reply"
            ? [
                "interrupt_agent does not answer the question on its own: the reply already sent is still delivered, so do not re-answer it.",
              ]
            : []),
          "Defer these reminders for a chosen number of minutes with defer_agent.",
        ],
        details,
      );
    case "stale":
      return notice(
        label,
        "stale",
        [
          `Agent ${label} has had no execution progress for ${formatDuration(input.pendingMs)}.`,
          ...request,
          NEXT(input.nextMs),
          "",
          `This is advisory inactivity, not proof of a hang. Use ${input.claude ? "inspect_agent" : "inspect_agent or read_agent_transcript"} if a diagnosis would change your decision, and do not repeat a read only because this reminder recurs.`,
          "Defer these reminders for a chosen number of minutes with defer_agent; steer_agent queues a cooperative correction; interrupt_agent abandons the current operation; stop_agent abandons the assignment.",
        ],
        details,
      );
  }
}

export function blockedNotice(input: {
  label: string;
  runId: string;
  requestId: string;
  blockedKind?: string;
  blockedMs: number;
  nextMs: number;
  excerpt?: string;
  excerptTruncated?: boolean;
}): OwnerNotice {
  const kind = input.blockedKind === undefined ? "" : ` (${input.blockedKind})`;
  return notice(
    input.label,
    "blocked",
    [
      `Agent ${input.label} has been blocked at a prompt${kind} for ${formatDuration(input.blockedMs)}, and it has not asked you a question with await_owner.`,
      `Request: ${input.requestId}`,
      NEXT(input.nextMs),
      "",
      ...(input.excerpt !== undefined
        ? [
            fenceScreen(input.excerpt),
            ...(input.excerptTruncated ? ["(The screen was cut to its last lines.)"] : []),
          ]
        : ["The screen could not be read; use inspect_agent to look at it."]),
      "",
      "Do not invent an answer or send guessed input. A person can answer it with `hc attach`; use stop_agent only if abandoning the assignment is intended.",
    ],
    { runId: input.runId, requestId: input.requestId, blockedKind: input.blockedKind },
  );
}

export function spendNotice(input: {
  label: string;
  runId: string;
  requestId: string;
  ceiling: "turns" | "wallClock";
  actual: number;
  limit: number;
  interrupted: boolean;
  interruptError?: string;
  nextMs: number;
}): OwnerNotice {
  const what =
    input.ceiling === "turns"
      ? `${input.actual} turns (delegation.maxTurnsPerAssignment is ${input.limit})`
      : `${formatDuration(input.actual)} (delegation.maxAssignmentWallClockMs is ${formatDuration(input.limit)})`;
  return notice(
    input.label,
    `spend-${input.ceiling}`,
    [
      `Agent ${input.label} has spent ${what} on one assignment.`,
      `Request: ${input.requestId}`,
      input.interrupted
        ? "pelegate interrupted its current operation; it has not been stopped."
        : `pelegate tried to interrupt it and could not (${input.interruptError ?? "unknown error"}); it is still running.`,
      NEXT(input.nextMs),
      "",
      "Decide whether the work should go on: steer_agent redirects it, stop_agent abandons it, or raise the ceiling in settings. pelegate never stops an agent on its own.",
    ],
    {
      runId: input.runId,
      requestId: input.requestId,
      ceiling: input.ceiling,
      actual: input.actual,
      limit: input.limit,
    },
  );
}

export interface ResumableAgent {
  label: string;
  definition: string;
  /** The session file, when it exists on disk. */
  sessionFile?: string;
  /** It ran on Claude Code (absent: pi), so it cannot be resumed. */
  claude?: boolean;
}

/** `resume_agent` call text for an exited agent whose session file exists. */
export function resumeCall(agent: ResumableAgent): string | undefined {
  return agent.sessionFile === undefined
    ? undefined
    : `resume_agent({ session: ${JSON.stringify(agent.sessionFile)}, task: "<what to continue>" })`;
}

function listAgents(agents: readonly ResumableAgent[], maxListed: number): string[] {
  const shown = agents.slice(0, maxListed).map((a) => {
    const call = resumeCall(a);
    return call === undefined
      ? `- ${a.label} (${a.definition}): ${a.claude ? "ran on Claude Code" : "no session file was found"}, so it cannot be resumed`
      : `- ${a.label} (${a.definition}): ${call}`;
  });
  if (agents.length > maxListed) shown.push(`- ... and ${agents.length - maxListed} more`);
  return shown;
}

/** One notice for a burst of terminals lost together (FM-22). */
export function holderLossNotice(
  agents: readonly ResumableAgent[],
  reasons: readonly string[],
  maxListed: number,
): OwnerNotice {
  return notice(
    undefined,
    "holder_lost",
    [
      `${agents.length} agent${agents.length === 1 ? "" : "s"} ended together because hc lost its terminal holder (${reasons.join(", ")}). Their assignments did not finish.`,
      ...listAgents(agents, maxListed),
      "",
      agents.every((a) => a.claude)
        ? "Nothing was restarted automatically. Start new agents only for the work still needed, to avoid a restart storm."
        : "Nothing was resumed automatically. Resume only the ones whose work is still needed, to avoid a restart storm.",
    ],
    { labels: agents.map((a) => a.label) },
  );
}

/** Owner-start summary of agents that did not survive (FM-23); informational, so it does not wake. */
export function recoveryNotice(agents: readonly ResumableAgent[], maxListed: number): OwnerNotice {
  return notice(
    undefined,
    "recovery",
    [
      `On startup, ${agents.length} agent${agents.length === 1 ? " was" : "s were"} found no longer running and marked exited.`,
      ...listAgents(agents, maxListed),
      "",
      "Nothing was resumed automatically.",
    ],
    { labels: agents.map((a) => a.label) },
    false,
  );
}
