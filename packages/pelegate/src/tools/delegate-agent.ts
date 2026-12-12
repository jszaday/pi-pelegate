// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: description and parameter docs ported from delegate_agent; terminals replace panes; label and thinking checks run in execute (no regex in schemas); supervisor, project and workspace wording dropped.

import { Type } from "typebox";
import { LABEL_PATTERN } from "../kinds/common.ts";
import type { DelegateRequest, DelegateResult } from "../ports/services.ts";
import type { GateInput, ToolDef } from "../ports/tool.ts";
import {
  FILE_HANDOFF_GUIDANCE,
  filesParameter,
  formatServiceError,
  fromOutcome,
  invalidParameter,
  stringEnum,
} from "../presentation/format.ts";

/** Same list as definitions/agent-definitions.ts VALID_THINKING_LEVELS; a test pins the match. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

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
      model: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Exact permitted provider/model ID for this assignment.",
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
    "Start one fresh bounded assignment in its own terminal. Choose the most focused eligible agent definition capable of completing the full task using its effective tools. The agent roster describes potential child capabilities, not your own callable tools. Parent and child tool permissions are independent; delegation does not grant either session the other's tools. Each definition runs on a harness, shown in list_agents: pi by default, or Claude Code when its frontmatter says `harness: claude`, or FreeHand (experimental) when it says `harness: freehand`; a definition that uses a Claude model through pi is still a pi definition. Prefer the most focused definition; use a general-purpose definition when broader capabilities are needed or no focused definition fits. The agent runs asynchronously: its result arrives as a message, so do not poll. Once you have its result its terminal closes by itself; follow up on a finished agent with resume_agent.",
  promptSnippet: "Delegate work to owned asynchronous agents",
  promptGuidelines: [
    "In `delegate_agent`, the `task` should state the purpose and the expected output.",
    FILE_HANDOFF_GUIDANCE,
  ],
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
        "Omit `model` and `thinking`, or ask the user to enable `delegation.allowAgentModelOverrides`.",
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
    `Delegated to ${r.definition} agent "${r.label}" (request ${r.requestId}) in ${r.cwd}.`,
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
