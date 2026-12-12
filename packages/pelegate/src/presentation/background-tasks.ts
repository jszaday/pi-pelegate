// Text forms of a published running-task summary, for list_agents and stop_agent.

import type { BackgroundTaskSummary } from "../ports/records.ts";

/** `bg3, bg4 (+2 more)`: at most `maxIds` ids, then how many are not named. */
export function formatTaskIds(summary: BackgroundTaskSummary, maxIds = summary.ids.length): string {
  const shown = summary.ids.slice(0, Math.max(0, maxIds));
  const more = summary.count - shown.length;
  return `${shown.join(", ")}${more > 0 ? `${shown.length > 0 ? " " : ""}(+${more} more)` : ""}`;
}
