// /pelegate: overview of this session's agents, with attach hints.

import type { CommandDef } from "@jszaday/pelegate/ports/tool";

/** One line, whitespace collapsed. */
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** At most `max` characters (code points); a cut text ends with an ellipsis inside that budget. */
const truncate = (text: string, max: number): string => {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
};

export const pelegateCommand: CommandDef = {
  name: "pelegate",
  description: "Show the agents this session delegated to, with hc attach hints",
  async run(_args, ctx) {
    const snap = ctx.view.snapshot();
    const notes: string[] = [];
    let level: "info" | "warning" = "info";
    if (ctx.endpoint === undefined) {
      level = "warning";
      notes.push(
        "hc could not be resolved, so agents cannot be started or inspected. Check hc.socketPath with /pelegate-settings hc, then run /reload.",
      );
    }
    if (snap.unavailable) {
      level = "warning";
      notes.push(
        "hc or the agent store could not be read, so this list may be incomplete. Check that `hc server start` is running, then run /pelegate again.",
      );
    }
    const hidden = snap.hiddenFinished ?? 0;
    if (hidden > 0) {
      notes.unshift(
        `${hidden} finished agent${hidden === 1 ? "" : "s"} hidden. Set ui.showFinishedAgents to true to show them, or ask the model to call list_agents with include_finished.`,
      );
    }
    if (snap.agents.length === 0) {
      notes.unshift(
        hidden > 0
          ? "No unfinished agents."
          : "No agents. Ask the model to start one with the delegate_agent tool.",
      );
    }
    const lines = snap.agents.map((a) => {
      const task = a.task ? truncate(oneLine(a.task), ctx.settings.ui.taskMaxChars) : "no task";
      const terminal = a.terminalId ?? "no terminal";
      return `${a.label}  ${a.state}  ${a.definition}  ${task}  ${terminal}`;
    });
    const attach = snap.agents
      .filter((a) => a.terminalId !== undefined)
      .map((a) => `hc attach ${a.terminalId}  (${a.label})`);
    const parts = [
      lines.join("\n"),
      attach.length === 0 ? "" : `Attach:\n${attach.join("\n")}`,
      notes.join("\n"),
    ].filter((p) => p !== "");
    return { text: parts.join("\n\n"), level };
  },
};
