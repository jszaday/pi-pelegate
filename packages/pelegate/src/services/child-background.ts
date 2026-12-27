// What a child says about background tasks (pi-bg) still running when its turn ends: the one nudge
// it gets before handing back, and the note a result carries when it hands back anyway.
//
// It also says which of the child's own agents were still working when a request was interrupted.
// An interrupt stops none of them and they are not background tasks (nothing asked the child to wait,
// and the tasks' closing advice does not fit), so they have their own field and notice.
//
// Decisions:
// - The note lists tasks until `budgetBytes` of text is used (the first task is always listed), then
//   counts the rest, so a child with hundreds of tasks cannot make a result unwritable.
// - Commands are single-line, bounded and credential-redacted: pi-bg passes the shell command
//   verbatim, so a multi-line script would swamp the nudge and the owner's notice, and a token or
//   password URL in it would reach the record and the owner's context.

import type { ResultRecord, RunningTaskNote } from "../ports/records.ts";
import type { BackgroundTask } from "../ports/runtime.ts";
import { inlineText } from "../kinds/sender-envelope.ts";
import { boundText, sanitizeErrorText } from "./child-text.ts";

const encoder = new TextEncoder();

// Redacts credentials (a command line can carry a token or a password URL) and collapses to one line.
const oneLine = (text: string): string => sanitizeErrorText(text);

/** Bounded notes for `tasks`, plus how many did not fit. */
export function noteRunningTasks(
  tasks: readonly BackgroundTask[],
  budgetBytes: number,
): { runningTasks: RunningTaskNote[]; runningTasksOmitted?: number } {
  const notes: RunningTaskNote[] = [];
  let used = 0;
  for (const task of tasks) {
    const command = boundText(oneLine(task.command), budgetBytes);
    // The description gets what the command left, so one task never exceeds the budget by much.
    const room = budgetBytes - encoder.encode(command).length;
    const description = task.description ? boundText(oneLine(task.description), room) : "";
    const note: RunningTaskNote = {
      id: task.id,
      command,
      ...(description && room > 0 ? { description } : {}),
    };
    const size = encoder.encode(`${note.id} ${note.command} ${note.description ?? ""}`).length;
    if (notes.length > 0 && used + size > budgetBytes) break;
    notes.push(note);
    used += size;
  }
  const omitted = tasks.length - notes.length;
  return { runningTasks: notes, ...(omitted > 0 ? { runningTasksOmitted: omitted } : {}) };
}

/** Bounded `labels`, plus how many did not fit; the first is always listed. */
export function noteRunningAgents(
  labels: readonly string[],
  budgetBytes: number,
): { runningAgents?: string[]; runningAgentsOmitted?: number } {
  const listed: string[] = [];
  let used = 0;
  for (const label of labels) {
    const bounded = boundText(label, budgetBytes);
    const size = encoder.encode(bounded).length;
    if (listed.length > 0 && used + size > budgetBytes) break;
    listed.push(bounded);
    used += size;
  }
  if (listed.length === 0) return {};
  const omitted = labels.length - listed.length;
  return { runningAgents: listed, ...(omitted > 0 ? { runningAgentsOmitted: omitted } : {}) };
}

/**
 * The owner-facing lines for an interrupted result whose agent left agents of its own working;
 * empty when none. With `maxBytes` the label lines are dropped from the end (counted in the "and N
 * more" line) until the notice fits; the header and the footer always stay.
 */
export function runningAgentsNotice(
  record: Pick<ResultRecord, "runningAgents" | "runningAgentsOmitted">,
  maxBytes = Number.POSITIVE_INFINITY,
): string[] {
  const labels = record.runningAgents;
  if (!labels || labels.length === 0) return [];
  const total = labels.length + (record.runningAgentsOmitted ?? 0);
  const header = `Warning: this agent was interrupted while ${total} of its own agent(s) were still running. The interrupt did not stop them:`;
  const footer =
    "Their reports are not part of this result. stop_agent on this agent, and close on result when it is on, stop them; if its terminal ends another way, they may keep running. Check this agent with inspect_agent before you give it more work.";
  const lines = labels.map((label) => `- ${inlineText(label)}`);
  return fitLines(header, lines, total, footer, maxBytes);
}

/**
 * `header`, as many of `lines` (one per listed item, of `total` items) as fit `maxBytes`, an "and N
 * more" line for the rest, and `footer`.
 */
function fitLines(
  header: string,
  lines: readonly string[],
  total: number,
  footer: string,
  maxBytes: number,
): string[] {
  let used = encoder.encode(`${header}\n${footer}`).length;
  const moreBytes = encoder.encode(`\n- ... and ${total} more`).length;
  const shown: string[] = [];
  for (const [i, line] of lines.entries()) {
    const size = encoder.encode(`\n${line}`).length;
    // Room for the "and N more" line is kept unless this is the last item and nothing was omitted.
    const reserve = i < total - 1 ? moreBytes : 0;
    if (used + size + reserve > maxBytes) break;
    used += size;
    shown.push(line);
  }
  const rest = total - shown.length;
  return [header, ...shown, ...(rest > 0 ? [`- ... and ${rest} more`] : []), footer];
}

function taskLines(notes: readonly RunningTaskNote[], omitted: number | undefined): string[] {
  const lines = notes.map(
    (n) => `- ${n.id}: ${n.command}${n.description ? ` (${n.description})` : ""}`,
  );
  if (omitted) lines.push(`- ... and ${omitted} more`);
  return lines;
}

/** The hidden message that asks a child with running tasks to settle them before it hands back. */
export function backgroundNudge(notes: readonly RunningTaskNote[], omitted?: number): string {
  return [
    "You are about to hand back your result to your owner, but these background tasks are still running in your process:",
    ...taskLines(notes, omitted),
    "Before you finish, do one of these: wait for them with bg_wait, stop them with bg_kill, or say plainly in your final answer that you are leaving them running on purpose and why. Your owner is told which tasks were still running when you hand back.",
  ].join("\n");
}

/**
 * The owner-facing lines for a result that handed back with tasks running; empty when none. With
 * `maxBytes` the task lines are dropped from the end (counted in the "and N more" line) until the
 * warning fits; the header and the closing advice always stay. `holdMs` (0: none, or close on result
 * off) is the close-on-result hold that applies to this child; the footer promises a hold only then.
 */
export function runningTasksNotice(
  record: Pick<ResultRecord, "runningTasks" | "runningTasksOmitted">,
  maxBytes = Number.POSITIVE_INFINITY,
  holdMs = 0,
): string[] {
  const notes = record.runningTasks;
  if (!notes || notes.length === 0) return [];
  const total = notes.length + (record.runningTasksOmitted ?? 0);
  const header = `Warning: this result is not final. ${total} background task(s) were still running in the agent's process when it handed back (it was asked once to wait for or stop them):`;
  const hold =
    holdMs > 0
      ? `While its terminal is live, it is held open until they end or delegation.closeOnResultHoldMs expires, then closed; closing stops the tasks. A turn the agent takes meanwhile reaches you as a separate message.`
      : "Closing its terminal (stop_agent, or close on result when it is on) stops them. A turn the agent takes meanwhile reaches you as a separate message.";
  const footer = `They may change the outcome. ${hold} Check with inspect_agent or resume_agent (using the result ref) before relying on this result.`;
  return fitLines(header, taskLines(notes, undefined), total, footer, maxBytes);
}
