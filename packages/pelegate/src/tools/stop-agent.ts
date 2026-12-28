// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: stop_agent description ported; saved session is named as the resume_agent continuation point; result lists stopped labels, removed terminals and warnings.

import { CLAUDE_CANNOT_RESUME } from "../kinds/resume-advice.ts";
import { Type } from "typebox";
import { formatTaskIds } from "../presentation/background-tasks.ts";
import { LABEL_PATTERN } from "../kinds/patterns.ts";
import { inlineText } from "../kinds/sender-envelope.ts";
import type { StopResult } from "../ports/services.ts";
import type { ToolDef } from "../ports/tool.ts";
import { fromOutcome, invalidParameter, warningLine } from "../presentation/format.ts";

const LABEL_RE = new RegExp(LABEL_PATTERN);
const LABEL_CHOICES =
  "lowercase letters, digits, `_` and `-`, starting with a letter, at most 32 characters";

const stopParameters = Type.Object(
  {
    agent: Type.String({
      minLength: 1,
      description: "Label of a live agent you directly own, as shown by list_agents.",
    }),
  },
  { additionalProperties: false },
);

export const stopAgent: ToolDef<typeof stopParameters> = {
  name: "stop_agent",
  label: "stop agent",
  description:
    "Stop an eligible directly owned agent and its owned descendants, abandoning unfinished assignments. Use it only to abandon unfinished work: a finished agent's terminal closes by itself once you have its result. Saved pi session history may remain eligible for explicit continuation with resume_agent. Does not complete or automatically restart the work.",
  promptSnippet: undefined,
  promptGuidelines: undefined,
  parameters: stopParameters,
  async execute(params, ctx, signal) {
    if (!LABEL_RE.test(params.agent)) return invalidParameter("agent", params.agent, LABEL_CHOICES);
    return fromOutcome(await ctx.services.delegation.stop(params.agent, signal), formatStopped);
  },
};

const TASK_OUTCOME = {
  exited:
    "its process exited without this stop killing it; whether they shut down cleanly is unconfirmed",
  killed: "its process had to be killed, so they may have been killed without their grace",
  unconfirmed: "it was not confirmed stopped, so they may still be running",
} as const;

const list = (items: readonly string[]) => (items.length > 0 ? items.join(", ") : "none");

function formatStopped(r: StopResult) {
  const lines = [
    `Stopped agent "${r.label}".`,
    `Stopped labels: ${list(r.stopped)}.`,
    `Removed terminals: ${list(r.removed)}.`,
    ...r.tasks.map(
      (t) =>
        `${t.label} held ${t.count} background task${t.count === 1 ? "" : "s"} (${formatTaskIds(t)}): ${TASK_OUTCOME[t.outcome]}.`,
    ),
    r.claude
      ? CLAUDE_CANNOT_RESUME
      : r.sessionFile !== undefined
        ? `Saved session kept at ${r.sessionFile}; resume_agent can continue it.`
        : "No saved session file was kept, so resume_agent cannot continue this agent.",
    ...r.warnings.map(warningLine),
  ];
  return {
    text: lines.map(inlineText).join("\n"),
    details: {
      label: r.label,
      stopped: r.stopped,
      removed: r.removed,
      tasks: r.tasks,
      sessionFile: r.sessionFile,
      warnings: r.warnings,
    },
  };
}
