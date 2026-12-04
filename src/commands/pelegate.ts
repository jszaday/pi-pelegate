// /pelegate: overview of this session's agents, with attach hints.

import type { CommandDef } from "../ports/tool.ts";

/** One line, whitespace collapsed. */
// TODO(overview-width): no ui setting bounds the task summary yet, so it is shown untruncated.
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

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
    if (snap.agents.length === 0) {
      notes.unshift("No agents. Ask the model to start one with the delegate_agent tool.");
    }
    const lines = snap.agents.map((a) => {
      const task = a.task ? oneLine(a.task) : "no task";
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
