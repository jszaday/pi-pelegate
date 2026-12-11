// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: description ported from resume_agent; terminals replace panes; session continuation goes through DelegationService.resume.

import { Type } from "typebox";
import type { DelegateResult } from "../ports/services.ts";
import type { ToolDef } from "../ports/tool.ts";
import {
  FILE_HANDOFF_GUIDANCE,
  filesParameter,
  fromOutcome,
  invalidParameter,
} from "../presentation/format.ts";

const resumeParameters = Type.Object(
  {
    session: Type.String({
      minLength: 1,
      description:
        "Result ref (result:<agent>#<index>), exact saved agent session file path, or full session UUID.",
    }),
    task: Type.String({
      minLength: 1,
      description: "Non-empty assignment. State the purpose and the expected output.",
    }),
    files: filesParameter(),
  },
  { additionalProperties: false },
);

export const resumeAgent: ToolDef<typeof resumeParameters> = {
  name: "resume_agent",
  label: "resume agent",
  description:
    "Start one bounded assignment from an eligible historical agent session selected by a directly owned result ref, exact path, or UUID. Retired sessions cannot be continued while context retirement is enabled. The agent runs asynchronously: its result arrives as a message, so do not poll.",
  promptGuidelines: [FILE_HANDOFF_GUIDANCE],
  parameters: resumeParameters,
  async execute(params, ctx, signal) {
    if (params.session.trim() === "")
      return invalidParameter("session", params.session, "a result ref, session file path or UUID");
    if (params.task.trim() === "")
      return invalidParameter("task", params.task, "a non-empty assignment");
    const request = {
      session: params.session,
      task: params.task,
      ...(params.files !== undefined ? { files: params.files } : {}),
    };
    return fromOutcome(await ctx.services.delegation.resume(request, signal), formatResumed);
  },
};

function formatResumed(r: DelegateResult) {
  const lines = [
    `Resumed ${r.definition} agent "${r.label}" (request ${r.requestId}) in ${r.cwd}.`,
    "It runs asynchronously; its result and any questions arrive as messages. Do not poll.",
    `To watch it, the user can run: ${r.attachCommand}`,
    ...r.warnings.map((w) => `Warning: ${w}`),
  ];
  return {
    text: lines.join("\n"),
    details: {
      label: r.label,
      runId: r.runId,
      requestId: r.requestId,
      terminalId: r.terminalId,
      definition: r.definition,
      cwd: r.cwd,
      sessionId: r.sessionId,
      attachCommand: r.attachCommand,
      warnings: r.warnings,
    },
  };
}
