// How an agent that holds a tool call for the owner's decision is shown (#235).

import type { ApprovalExpansion } from "../ports/definitions.ts";
import type { PendingApproval } from "../ports/records.ts";

const MS_PER_SECOND = 1000; // pelegate-protocol: milliseconds in a second
const SECONDS_PER_MINUTE = 60; // pelegate-protocol: seconds in a minute
const ARGS_INDENT = 2; // pelegate-protocol: display indent of a call's arguments

/** The arguments of a held call as the owner reads them: pretty JSON, never shortened. */
export function formatArgs(args: Record<string, unknown>): string {
  return JSON.stringify(args, null, ARGS_INDENT);
}

/** `3m 05s`, `42s` or `expired`: the time until `expiresAt`. */
export function timeLeft(expiresAt: number, now: number): string {
  const seconds = Math.ceil((expiresAt - now) / MS_PER_SECOND);
  if (seconds <= 0) return "expired";
  if (seconds < SECONDS_PER_MINUTE) return `${seconds}s`;
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
  return `${minutes}m ${String(seconds % SECONDS_PER_MINUTE).padStart(String(SECONDS_PER_MINUTE).length, "0")}s`;
}

/** `awaiting-approval: bash (approval <id>, 3m 05s left)`: the text of a pending approval. */
export function approvalState(pending: PendingApproval, now: number): string {
  const left = timeLeft(pending.expiresAt, now);
  return `awaiting-approval: ${pending.tool} (approval ${pending.id}, ${left === "expired" ? "expired" : `${left} left`})`;
}

/** `, awaiting-approval: ...` for a row with a pending approval; "" when none. */
export function approvalClause(agent: { pendingApproval?: PendingApproval }, now: number): string {
  return agent.pendingApproval ? `, ${approvalState(agent.pendingApproval, now)}` : "";
}

/** What `approvalTools: ["*"]` became, as one line of a launch result; none when it was not used. */
export function expansionLines(expansion: ApprovalExpansion | undefined): string[] {
  if (!expansion) return [];
  const { gated, ownerGated, unusable } = expansion;
  const parts = [
    gated.length > 0
      ? `approval ("*"): its calls to ${gated.join(", ")} wait for your answer.`
      : `approval ("*"): no tool is gated.`,
  ];
  if (ownerGated.length > 0)
    parts.push(
      `You need approval yourself for ${ownerGated.join(", ")}, so approving those asks your owner first unless it gave you a run grant.`,
    );
  if (unusable.length > 0)
    parts.push(
      `Left out because their names cannot be passed to an agent: ${unusable.map((name) => JSON.stringify(name)).join(", ")}.`,
    );
  return [parts.join(" ")];
}
