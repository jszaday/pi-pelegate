// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: description and parameter docs ported from delegate_agent; terminals replace panes; label and thinking checks run in execute (no regex in schemas); supervisor, project and workspace wording dropped.

import { Type } from "typebox";
import { LABEL_PATTERN } from "../kinds/patterns.ts";
import { inlineText } from "../kinds/sender-envelope.ts";
import type { DelegateRequest, DelegateResult } from "../ports/services.ts";
import type { GateInput, ToolDef } from "../ports/tool.ts";
import {
  FILE_HANDOFF_GUIDANCE,
  filesParameter,
  formatServiceError,
  fromOutcome,
  invalidParameter,
  stringEnum,
  warningLine,
} from "../presentation/format.ts";
import { expansionLines } from "../presentation/approval.ts";

/** Same list as definitions/agent-definitions.ts VALID_THINKING_LEVELS; a test pins the match. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const HARNESSES = ["pi", "claude"] as const;

const LABEL_RE = new RegExp(LABEL_PATTERN);

const labelDescription =
  "Optional concise, task-specific logical agent label (e.g. review-auth-tokens), without sensitive details. " +
  "Lowercase letters, digits, `_` and `-`, starting with a letter, at most 32 characters; a definition-based label is chosen when omitted.";

/** The widest schema; the gated schema is a subset, and execute treats gated fields as optional. */
const fullSchema = () =>
  Type.Object(
    {
      definition: Type.String({
        minLength: 1,
        description: "Agent definition for a fresh agent.",
      }),
      task: Type.String({
        minLength: 1,
        description:
          "Non-empty assignment. State the purpose and the expected output, and include everything the agent needs: it does not see your conversation.",
      }),
      label: Type.Optional(Type.String({ description: labelDescription })),
      files: filesParameter(),
      harness: Type.Optional(
        stringEnum(HARNESSES, { description: "Harness for a definition with `harness: any`." }),
      ),
      model: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "provider/model ID for this assignment, if the owner's settings permit it. Omit to use the definition's model, then the host default.",
        }),
      ),
      thinking: Type.Optional(
        stringEnum(THINKING_LEVELS, { description: "Thinking level for this assignment." }),
      ),
      cwd: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Optional execution directory for this fresh agent. Relative paths resolve against your cwd.",
        }),
      ),
    },
    { additionalProperties: false },
  );

type DelegateSchema = ReturnType<typeof fullSchema>;

/** As in herdsman, only a top-level owner may choose a directory, and only when the setting allows it. */
const cwdAllowed = (gate: GateInput): boolean =>
  gate.settings.delegation.allowAgentCwdOverride && !gate.scope.isChild;

/** Gate-dependent schema: `model`/`thinking` and `cwd` appear only when settings allow them. */
function delegateParameters(gate: GateInput): DelegateSchema {
  const { properties, ...rest } = fullSchema();
  const props: Record<string, unknown> = { ...properties };
  if (!gate.settings.delegation.allowAgentModelOverrides) {
    delete props["model"];
    delete props["thinking"];
  }
  if (!cwdAllowed(gate)) delete props["cwd"];
  // The static type stays the widest; gated fields are optional and execute handles absence.
  return { ...rest, properties: props } as unknown as DelegateSchema;
}

export const delegateAgent: ToolDef<DelegateSchema> = {
  name: "delegate_agent",
  label: "delegate agent",
  description:
    "Start one fresh bounded assignment in its own terminal. Choose the most focused eligible definition that can complete the full task with its effective tools; the roster lists the child's capabilities, not your own tools, and delegation grants neither session the other's tools. Each definition runs on pi by default or Claude Code with `harness: claude`; for `harness: any` the parameter decides, else the user's setting; see list_agents. Use a general-purpose definition only when no focused one fits. The result arrives as a message, so do not poll. Its terminal closes once you have the result; follow up with resume_agent.",
  promptSnippet: "Delegate work to owned asynchronous agents",
  promptGuidelines: [FILE_HANDOFF_GUIDANCE],
  parameters: delegateParameters,
  async execute(params, ctx, signal) {
    if (params.task.trim() === "")
      return invalidParameter("task", params.task, "a non-empty assignment");
    if (params.definition.trim() === "")
      return invalidParameter("definition", params.definition, "a name listed by list_agents");
    const modelGated = params.model !== undefined || params.thinking !== undefined;
    if (modelGated && !ctx.settings.delegation.allowAgentModelOverrides)
      return notAllowed(
        params.model !== undefined ? "model" : "thinking",
        "Model overrides are disabled.",
        "Omit `model` and `thinking` to use the default, or ask the user to set `delegation.allowAgentModelOverrides` to true in their global (not project) pelegate settings.",
      );
    if (params.cwd !== undefined && !cwdAllowed(ctx))
      return notAllowed(
        "cwd",
        ctx.scope.isChild
          ? "Only a top-level owner may choose a working directory."
          : "Choosing a working directory is disabled.",
        ctx.scope.isChild
          ? "Omit `cwd`; the agent starts in your directory."
          : "Omit `cwd`, or ask the user to enable `delegation.allowAgentCwdOverride`.",
      );
    if (params.harness !== undefined && !HARNESSES.includes(params.harness))
      return invalidParameter("harness", params.harness, HARNESSES);
    if (params.label !== undefined && !LABEL_RE.test(params.label))
      return invalidParameter(
        "label",
        params.label,
        "lowercase letters, digits, `_` and `-`, starting with a letter, at most 32 characters",
      );
    if (
      params.thinking !== undefined &&
      !(THINKING_LEVELS as readonly string[]).includes(params.thinking)
    )
      return invalidParameter("thinking", params.thinking, THINKING_LEVELS);

    const request: DelegateRequest = {
      definition: params.definition,
      task: params.task,
      ...(params.label !== undefined ? { label: params.label } : {}),
      ...(params.files !== undefined ? { files: params.files } : {}),
      ...(params.model !== undefined ? { model: params.model } : {}),
      ...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
      ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
      ...(params.harness !== undefined ? { harness: params.harness } : {}),
    };
    return fromOutcome(await ctx.services.delegation.delegate(request, signal), formatDelegated);
  },
};

function notAllowed(field: string, message: string, action: string) {
  return formatServiceError({
    code: "not_allowed",
    message: `Parameter \`${field}\` is not allowed: ${message}`,
    action,
    detail: { field },
  });
}

function formatDelegated(r: DelegateResult) {
  const lines = [
    `Delegated to ${r.definition} agent "${r.label}". Its result and questions arrive as messages; do not poll.`,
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
