// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: interrupt_agent description and guidance ported; herdsman's steer fallback sentence dropped (the messaging port has no such path); result reports what hc observed, or that no terminal was live.

import { Type } from "typebox";
import { LABEL_PATTERN } from "../kinds/common.ts";
import type { AgentMessageRequest, InterruptReceipt } from "../ports/services.ts";
import type { ToolDef } from "../ports/tool.ts";
import {
  FILE_HANDOFF_GUIDANCE,
  filesParameter,
  fromOutcome,
  invalidParameter,
} from "../presentation/format.ts";

const LABEL_RE = new RegExp(LABEL_PATTERN);
const LABEL_CHOICES =
  "lowercase letters, digits, `_` and `-`, starting with a letter, at most 32 characters";

const interruptParameters = Type.Object(
  {
    agent: Type.String({
      minLength: 1,
      description: "Label of a live agent you directly own, as shown by list_agents.",
    }),
    message: Type.String({
      minLength: 1,
      description:
        "Replacement direction for the same assignment, given after the current operation is cancelled. State it in full: the agent does not see your conversation.",
    }),
    files: filesParameter(),
  },
  { additionalProperties: false },
);

export const interruptAgent: ToolDef<typeof interruptParameters> = {
  name: "interrupt_agent",
  label: "interrupt agent",
  description:
    "Request cancellation of a live agent's current pi operation and continuation of the same assignment with replacement direction. Acceptance does not prove settlement or continuation.",
  promptSnippet: undefined,
  promptGuidelines: [FILE_HANDOFF_GUIDANCE],
  parameters: interruptParameters,
  async execute(params, ctx, signal) {
    if (!LABEL_RE.test(params.agent)) return invalidParameter("agent", params.agent, LABEL_CHOICES);
    if (params.message.trim() === "")
      return invalidParameter("message", params.message, "a non-empty message");
    const request: AgentMessageRequest = {
      agent: params.agent,
      message: params.message,
      ...(params.files !== undefined ? { files: params.files } : {}),
    };
    return fromOutcome(await ctx.services.messaging.interrupt(request, signal), formatInterrupted);
  },
};

function formatInterrupted(r: InterruptReceipt) {
  const hcLine =
    r.hc !== undefined
      ? `hc reported key ${r.hc.key} and outcome ${r.hc.outcome}.`
      : "No live terminal for this agent, so hc was not signalled; only the interrupt record was written.";
  const lines = [
    `Interrupt requested for agent "${r.label}" (record ${r.recordId}, request ${r.requestId}).`,
    hcLine,
    "Acceptance does not prove the agent settled or continued its assignment; check list_agents before assuming it did.",
  ];
  return {
    text: lines.join("\n"),
    details: {
      label: r.label,
      recordId: r.recordId,
      requestId: r.requestId,
      attachments: r.attachments,
      hc: r.hc,
    },
  };
}
