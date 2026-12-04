// Concurrent-child cap (design section 3 step 1). Pure over agent statuses.

import type { AgentStatus, Outcome } from "../ports/services.ts";
import type { Settings } from "../settings/schema.ts";

export type CapacitySettings = Pick<Settings["delegation"], "maxConcurrentChildren">;

/**
 * Whether an agent occupies a slot: its mailbox lifecycle is not `exited` and hc has not reported
 * its terminal finished or removed. A settled agent whose terminal still runs counts, because it
 * can be steered or resumed without a launch. `unknown` liveness counts (fail closed).
 */
export function occupiesSlot(status: Pick<AgentStatus, "lifecycle" | "liveness">): boolean {
  return (
    status.lifecycle !== "exited" && status.liveness !== "finished" && status.liveness !== "removed"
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
