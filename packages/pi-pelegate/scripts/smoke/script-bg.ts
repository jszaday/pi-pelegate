// The scripted model for the pi-bg smoke scenario (scripts/smoke-pi-bg.ts): a pure function from
// (depth, transcript, log path) to the next assistant reply.
//
// Turn rules, decided from the last message only:
// - root, first user message: delegate one worker.
// - root, last is the tool result of delegate_agent: say we are waiting.
// - root, last is a delivered result carrying pelegate's "not final" warning: stop the worker.
// - root, last is a delivered result without the warning: report it as unexpected (the harness
//   fails on it; the text deliberately lacks BG_FINAL_PREFIX).
// - root, last is the tool result of stop_agent: the final report, carrying the stop report.
// - worker, first user message: start a background task that traps TERM and logs a clean exit.
// - worker, last is the tool result of bash: end the turn with the task running.
// - anything else (including pelegate's nudge to the worker): "Noted.", which ends the turn.

import { SMOKE_BG } from "./config.ts";
import { NOTED, textOf, WAITING, type Block, type ScriptMessage } from "./script.ts";

export const BG_FINAL_PREFIX = "Final report: the worker was stopped.";
export const BG_UNEXPECTED = "Unexpected: the worker's result carried no running-tasks warning.";
/** The line pelegate puts in a result handed back with background tasks still running. */
export const NOT_FINAL = "this result is not final";
export const WORKER_DONE = "Started the task; leaving it running on purpose.";

/**
 * The task's command: traps TERM, kills its sleep, logs the clean exit, and waits. It logs the pids
 * of its shell and its sleep itself: a task stopped soon after it started can live and die between
 * two looks at /proc (#400).
 */
export function taskCommand(logFile: string): string {
  return `: ${SMOKE_BG.marker}; echo "pid $$" >> "${logFile}"; trap 'kill "$p" 2>/dev/null; echo ${SMOKE_BG.cleanExit} >> "${logFile}"; exit 0' TERM; sleep 600 & p=$!; echo "pid $p" >> "${logFile}"; wait "$p"`;
}

/** The pids a task wrote to its log: its shell's, then its sleep's. */
export function loggedPids(log: string): number[] {
  return [...log.matchAll(/^pid (\d+)$/gmu)].map((match) => Number(match[1]));
}

export function decideBg(
  depth: number,
  messages: readonly ScriptMessage[],
  logFile: string,
): Block[] {
  const last = messages.at(-1);
  if (!last) return [{ type: "text", text: NOTED }];
  const firstTurn = last.role === "user" && !messages.some((m) => m.role === "toolResult");
  if (depth === 0) {
    if (last.role === "toolResult" && last.toolName === "delegate_agent")
      return [{ type: "text", text: WAITING }];
    if (last.role === "toolResult" && last.toolName === "stop_agent")
      return [{ type: "text", text: `${BG_FINAL_PREFIX}\n${textOf(last)}` }];
    if (firstTurn)
      return [
        {
          type: "toolCall",
          name: "delegate_agent",
          arguments: {
            definition: SMOKE_BG.definition,
            label: SMOKE_BG.label,
            task: SMOKE_BG.task,
          },
        },
      ];
    const text = last.role === "user" ? textOf(last) : "";
    if (text.includes('kind="result"')) {
      if (text.includes(NOT_FINAL))
        return [
          {
            type: "toolCall",
            name: "stop_agent",
            arguments: { agent: SMOKE_BG.label },
          },
        ];
      return [{ type: "text", text: BG_UNEXPECTED }];
    }
    return [{ type: "text", text: NOTED }];
  }
  if (last.role === "toolResult" && last.toolName === "bash")
    return [{ type: "text", text: WORKER_DONE }];
  if (firstTurn)
    return [
      {
        type: "toolCall",
        name: "bash",
        arguments: {
          command: taskCommand(logFile),
          run_in_background: true,
          description: "smoke task",
        },
      },
    ];
  return [{ type: "text", text: NOTED }];
}
