// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: description ported from resume_agent; terminals replace panes; session continuation goes through DelegationService.resume.

import { Type } from "typebox";
import { inlineText } from "../kinds/sender-envelope.ts";
import type { DelegateResult } from "../ports/services.ts";
import type { ToolDef } from "../ports/tool.ts";
import {
  FILE_HANDOFF_GUIDANCE,
  filesParameter,
  fromOutcome,
  invalidParameter,
  warningLine,
} from "../presentation/format.ts";
import { expansionLines } from "../presentation/approval.ts";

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
    "Start one bounded assignment from an eligible historical pi agent session, selected by a directly owned result ref, exact path, or UUID. Retired sessions cannot be continued while context retirement is enabled.",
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
    `Resumed ${r.definition} agent "${r.label}". Its result and questions arrive as messages; do not poll.`,
    r.model === undefined ? `model: ${r.modelSource}` : `model: ${r.model} (${r.modelSource})`,
    `harness: ${r.harness}`,
    ...(r.projectDefinition === undefined
      ? []
      : [`definition: from this project (${r.projectDefinition})`]),
    ...expansionLines(r.approvalExpansion),
    ...r.warnings.map(warningLine),
  ];
  return {
    text: lines.map(inlineText).join("\n"),
    details: {
      label: r.label,
      model: r.model,
      modelSource: r.modelSource,
      runId: r.runId,
      requestId: r.requestId,
      terminalId: r.terminalId,
      definition: r.definition,
      harness: r.harness,
      ...(r.projectDefinition === undefined ? {} : { projectDefinition: r.projectDefinition }),
      cwd: r.cwd,
      sessionId: r.sessionId,
      attachCommand: r.attachCommand,
      ...(r.approvalExpansion === undefined ? {} : { approvalExpansion: r.approvalExpansion }),
      warnings: r.warnings,
    },
  };
}
