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
// - worker, first user message: start two processes that outlive their bash task.
// - worker, when that result carries no leftover report (pi-bg drops it when its scan takes longer
//   than 250 ms): kill the two and start a new pair, a few times. Reading the report with bg_status
//   instead would not do: pi-bg stops only what a result or notification reported.
// - worker, then, by the last tool result: adopt the first one with bg_adopt, leave the second
//   (#58: pelegate's child default stops it), record in the log which of the two is still alive,
//   kill the adopted one, and start a background task that traps TERM and logs a clean exit.
// - worker, last is the tool result of that background task: end the turn with it running.
// - anything else (including pelegate's nudge to the worker): "Noted.", which ends the turn.

import { SMOKE_BG } from "./config.ts";
import { NOTED, textOf, WAITING, type Block, type ScriptMessage } from "./script.ts";

export const BG_FINAL_PREFIX = "Final report: the worker was stopped.";
export const BG_UNEXPECTED = "Unexpected: the worker's result carried no running-tasks warning.";
/** The line pelegate puts in a result handed back with background tasks still running. */
export const NOT_FINAL = "this result is not final";
/** What the worker's check writes when adoption and the stop policy both worked. */
export const LEFTOVERS_OK = "leftovers-checked adopted=alive left=gone";
/** How often the worker starts its leftovers while no result reports them. */
export const LEFTOVER_ATTEMPTS = 5;
export const WORKER_DONE = "Started the task; leaving it running on purpose.";

/**
 * The task's command: traps TERM, kills its sleep, logs the clean exit, and waits. It logs the pids
 * of its shell and its sleep itself: a task stopped soon after it started can live and die between
 * two looks at /proc (#400).
 */
export function taskCommand(logFile: string): string {
  return `: ${SMOKE_BG.marker}; echo "pid $$" >> "${logFile}"; trap 'kill "$p" 2>/dev/null; echo ${SMOKE_BG.cleanExit} >> "${logFile}"; exit 0' TERM; sleep 600 & p=$!; echo "pid $p" >> "${logFile}"; wait "$p"`;
}

/**
 * Leaves two processes behind in the task's process group and names them in the output and the log.
 */
export function leftoverCommand(logFile: string): string {
  return `sleep 600 >/dev/null 2>&1 & a=$!; sleep 600 >/dev/null 2>&1 & b=$!; echo "adopt-pid $a"; echo "leave-pid $b"; echo "adopt-pid $a" >> "${logFile}"; echo "leave-pid $b" >> "${logFile}"`;
}

/**
 * Waits, at most 10 s, for the left process to be gone, then records which of the two is alive. The
 * adopted one must be, or nothing shows that only the unadopted one was stopped.
 */
export function leftoverCheckCommand(logFile: string, adopted: string, left: string): string {
  return `for _ in $(seq 100); do kill -0 ${left} 2>/dev/null || break; sleep 0.1; done; state() { if kill -0 "$1" 2>/dev/null; then echo alive; else echo gone; fi; }; echo "leftovers-checked adopted=$(state ${adopted}) left=$(state ${left})" | tee -a "${logFile}"`;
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
  if (firstTurn) return [bash(leftoverCommand(logFile), "smoke leftovers")];
  if (last.role !== "toolResult") return [{ type: "text", text: NOTED }];
  const results = messages
    .filter((m) => m.role === "toolResult")
    .map(textOf)
    .join("\n");
  // The last attempt's pids: a repeated one has killed those before it.
  const pids = [...results.matchAll(/^adopt-pid (\d+)$/gmu)];
  const adopted = pids.at(-1)?.[1];
  const left = [...results.matchAll(/^leave-pid (\d+)$/gmu)].at(-1)?.[1];
  if (last.toolName === "bg_kill")
    return [bash(taskCommand(logFile), "smoke task", { run_in_background: true })];
  if (last.toolName === "bg_adopt") {
    if (adopted && left) return [bash(leftoverCheckCommand(logFile, adopted, left), "smoke check")];
  } else if (last.toolName === "bash") {
    const text = textOf(last);
    if (text.includes("leftovers-checked")) {
      const task = /Adopted pid \d+ of bg\d+ as (bg\d+)\./u.exec(results)?.[1];
      if (task) return [{ type: "toolCall", name: "bg_kill", arguments: { id: task } }];
    } else if (text.includes("adopt-pid")) {
      const from = /\(id (bg\d+) and the pid\)/u.exec(text)?.[1];
      if (adopted && from)
        return [
          { type: "toolCall", name: "bg_adopt", arguments: { id: from, pid: Number(adopted) } },
        ];
      if (adopted && left && pids.length < LEFTOVER_ATTEMPTS)
        return [
          bash(
            // The pause lets the late scan end, so that the next one does not wait behind it.
            `kill ${adopted} ${left} 2>/dev/null; sleep 1; ${leftoverCommand(logFile)}`,
            "smoke leftovers",
          ),
        ];
    } else return [{ type: "text", text: WORKER_DONE }];
  }
  // A missing report or pid: end the turn, and let the harness fail on what did not happen.
  return [{ type: "text", text: NOTED }];
}

function bash(command: string, description: string, extra: Record<string, unknown> = {}): Block {
  return { type: "toolCall", name: "bash", arguments: { command, ...extra, description } };
}
