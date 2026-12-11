// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: steer_agent description, parameters and guidance ported; agent label checked in execute; result names the record and request and states that steering does not interrupt.

import { Type } from "typebox";
import { LABEL_PATTERN } from "../kinds/common.ts";
import type { AgentMessageRequest, MessageReceipt } from "../ports/services.ts";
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

const steerParameters = Type.Object(
  {
    agent: Type.String({
      minLength: 1,
      description: "Label of a live agent you directly own, as shown by list_agents.",
    }),
    message: Type.String({
      minLength: 1,
      description:
        "Replacement or additional direction for the agent's current assignment. State it in full: the agent does not see your conversation.",
    }),
    files: filesParameter(),
  },
  { additionalProperties: false },
);

export const steerAgent: ToolDef<typeof steerParameters> = {
  name: "steer_agent",
  label: "steer agent",
  description: "Cooperatively change a live direct agent's current assignment.",
  promptSnippet: undefined,
  promptGuidelines: [FILE_HANDOFF_GUIDANCE],
  parameters: steerParameters,
  async execute(params, ctx, signal) {
    if (!LABEL_RE.test(params.agent)) return invalidParameter("agent", params.agent, LABEL_CHOICES);
    if (params.message.trim() === "")
      return invalidParameter("message", params.message, "a non-empty message");
    const request: AgentMessageRequest = {
      agent: params.agent,
      message: params.message,
      ...(params.files !== undefined ? { files: params.files } : {}),
    };
    return fromOutcome(await ctx.services.messaging.steer(request, signal), formatSteered);
  },
};

function formatSteered(r: MessageReceipt) {
  const lines = [
    `Steering message recorded for agent "${r.label}" (record ${r.recordId}, request ${r.requestId}).`,
    "It does not interrupt the current operation. Do not poll for a reply.",
  ];
  return {
    text: lines.join("\n"),
    details: {
      label: r.label,
      recordId: r.recordId,
      requestId: r.requestId,
      attachments: r.attachments,
    },
  };
}
