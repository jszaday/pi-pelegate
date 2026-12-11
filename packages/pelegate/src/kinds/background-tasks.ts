// The running-task summary a child publishes in its mailbox state (text forms for the owner are in
// presentation/background-tasks.ts). Pure.
//
// Decisions:
// - Ids only, bounded: the widget and the listing need to name tasks, not describe them (commands
//   travel in a result's `runningTasks`), and a state write must stay small with hundreds of tasks.
// - `count` is the full number, so the text can say "+N more" for the ids it dropped.

import type { BackgroundTaskSummary } from "../ports/records.ts";
import type { BackgroundTask } from "../ports/runtime.ts";

/** A published task id: pi-bg ids look like `bg3`; anything else is not named (only counted). */
export const BACKGROUND_TASK_ID_PATTERN = "^[A-Za-z0-9_-]{1,32}$"; // pelegate-protocol: bound of the published state field
const ID_RE = new RegExp(BACKGROUND_TASK_ID_PATTERN);

/** Most task ids a published summary names; `count` still reports every task. */
export const BACKGROUND_TASK_IDS_MAX = 8; // pelegate-protocol: bound of the published state field

/** The summary of `tasks`, or undefined when none run. */
export function summarizeTasks(
  tasks: readonly BackgroundTask[],
): BackgroundTaskSummary | undefined {
  if (tasks.length === 0) return undefined;
  return {
    count: tasks.length,
    ids: tasks
      .map((t) => t.id)
      .filter((id) => ID_RE.test(id))
      .slice(0, BACKGROUND_TASK_IDS_MAX),
  };
}

export function sameSummary(
  a: BackgroundTaskSummary | undefined,
  b: BackgroundTaskSummary | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.count === b.count && a.ids.length === b.ids.length && a.ids.every((id, i) => id === b.ids[i])
  );
}
