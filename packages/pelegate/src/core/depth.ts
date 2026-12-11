// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: depth checks from agent-controller.ts delegate path, returning ServiceError results.
//
// Delegation depth. The owning session is depth 0; its children are depth 1.

import type { Outcome } from "../ports/services.ts";
import type { Settings } from "../settings/schema.ts";

export type DepthSettings = Pick<Settings["delegation"], "maxAgentDepth">;

/** Depth of a child started by a session at `ownDepth`. */
export function childDepth(ownDepth: number): number {
  return ownDepth + 1;
}

/** Whether a session at `ownDepth` may start a child. */
export function canDelegate(ownDepth: number, settings: DepthSettings): boolean {
  return childDepth(ownDepth) <= settings.maxAgentDepth;
}

/** `ok` with the child's depth, or `depth_exceeded` naming both depths and the setting to raise. */
export function checkDepth(ownDepth: number, settings: DepthSettings): Outcome<number> {
  if (canDelegate(ownDepth, settings)) return { ok: true, value: childDepth(ownDepth) };
  return {
    ok: false,
    error: {
      code: "depth_exceeded",
      message: `This agent is at depth ${ownDepth} and delegation.maxAgentDepth is ${settings.maxAgentDepth}, so it cannot start another agent.`,
      action:
        "Do the work directly or ask the owner to raise delegation.maxAgentDepth in the pelegate settings.",
      detail: { depth: ownDepth, limit: settings.maxAgentDepth },
    },
  };
}

/**
 * The depth a process was told (its environment) must equal the depth the durable records give
 * it; the records win, so a mismatch refuses delegation instead of trusting the environment.
 */
export function checkDepthConsistency(told: number, recorded: number): Outcome<number> {
  if (told === recorded) return { ok: true, value: recorded };
  return {
    ok: false,
    error: {
      code: "invalid_request",
      message: `This agent was told it is at depth ${told} but the mailbox records place it at depth ${recorded}; the records are authoritative, so it cannot start another agent.`,
      action: "Restart it from its owner instead of editing its environment.",
      detail: { told, recorded },
    },
  };
}
