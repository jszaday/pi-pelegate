// Concurrent-child cap and tree-wide cap (design section 3 step 1, amendment R8). Pure over agent
// statuses.

import type { AgentStatus, Outcome } from "../ports/services.ts";
import type { Settings } from "../settings/schema.ts";

export type CapacitySettings = Pick<Settings["delegation"], "maxConcurrentChildren">;
export type ScopeCapacitySettings = Pick<Settings["delegation"], "maxScopeAgents">;

/**
 * Whether an agent occupies a slot: it is live and unsettled. A `settled` or `exited` mailbox
 * lifecycle frees the slot, and so does hc reporting the terminal `finished` or `removed`; a settled
 * agent can still be steered or resumed (resume re-runs the capacity check). `unknown` liveness
 * counts (fail closed).
 */
export function occupiesSlot(status: Pick<AgentStatus, "lifecycle" | "liveness">): boolean {
  return (
    status.lifecycle !== "settled" &&
    status.lifecycle !== "exited" &&
    status.liveness !== "finished" &&
    status.liveness !== "removed"
  );
}

export function countLiveChildren(
  statuses: readonly Pick<AgentStatus, "lifecycle" | "liveness">[],
): number {
  return statuses.filter(occupiesSlot).length;
}

/** `ok` while a new child fits, else `capacity` with the count, the limit and what to stop. */
export function checkCapacity(
  statuses: readonly Pick<AgentStatus, "lifecycle" | "liveness" | "label">[],
  settings: CapacitySettings,
): Outcome<number> {
  const live = countLiveChildren(statuses);
  if (live < settings.maxConcurrentChildren) return { ok: true, value: live };
  return {
    ok: false,
    error: {
      code: "capacity",
      message: `${live} agents are live and delegation.maxConcurrentChildren is ${settings.maxConcurrentChildren}.`,
      action:
        "Wait for a running agent to finish, stop one with stop_agent, or raise delegation.maxConcurrentChildren.",
      detail: { live, limit: settings.maxConcurrentChildren },
    },
  };
}

/**
 * The tree-wide cap: `liveInScope` is the number of live, unsettled agents at every depth in one
 * scope (counted from hc `pelegate.scope` labels by the caller). `ok` while a new agent fits.
 */
export function checkScopeCapacity(
  liveInScope: number,
  settings: ScopeCapacitySettings,
): Outcome<number> {
  if (liveInScope < settings.maxScopeAgents) return { ok: true, value: liveInScope };
  return {
    ok: false,
    error: {
      code: "capacity",
      message: `${liveInScope} agents are live across all depths of this scope and delegation.maxScopeAgents is ${settings.maxScopeAgents}.`,
      action:
        "Wait for agents in the tree to finish, stop one with stop_agent, or raise delegation.maxScopeAgents.",
      detail: { liveInScope, limit: settings.maxScopeAgents },
    },
  };
}
