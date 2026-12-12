// What a child says about background tasks (pi-bg) still running when its turn ends: the one nudge
// it gets before handing back, and the note a result carries when it hands back anyway.
//
// Decisions:
// - The note lists tasks until `budgetBytes` of text is used (the first task is always listed), then
//   counts the rest, so a child with hundreds of tasks cannot make a result unwritable.
// - Commands are single-line, bounded and credential-redacted: pi-bg passes the shell command
//   verbatim, so a multi-line script would swamp the nudge and the owner's notice, and a token or
//   password URL in it would reach the record and the owner's context.

import type { ResultRecord, RunningTaskNote } from "../ports/records.ts";
import type { BackgroundTask } from "../ports/runtime.ts";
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
      ? `While its terminal is live, it is held open until they end or delegation.closeOnResultHoldMs expires, then closed; closing stops the tasks, and a turn the agent takes after handing back is still dropped (#55).`
      : "Closing its terminal (stop_agent, or close on result when it is on) stops them, and a turn the agent takes after handing back is still dropped (#55).";
  const footer = `They may change the outcome. ${hold} Check with inspect_agent or resume_agent (using the result ref) before relying on this result.`;
  let used = encoder.encode(`${header}\n${footer}`).length;
  const moreBytes = encoder.encode(`\n- ... and ${total} more`).length;
  const shown: RunningTaskNote[] = [];
  for (const [i, note] of notes.entries()) {
    const size = encoder.encode(`\n${taskLines([note], undefined)[0]}`).length;
    // Room for the "and N more" line is kept unless this is the last task and nothing was omitted.
    const reserve = i < total - 1 ? moreBytes : 0;
    if (used + size + reserve > maxBytes) break;
    used += size;
    shown.push(note);
  }
  return [header, ...taskLines(shown, total - shown.length || undefined), footer];
}
