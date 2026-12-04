// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: notify_owner ported onto ChildRuntimeService; owner terms adapted, the notice never blocks the assignment.

import { Type } from "typebox";
import type { OwnerMessageRequest } from "../ports/services.ts";
import type { ChildToolContext, ToolDef, ToolResult } from "../ports/tool.ts";
import {
  FILE_HANDOFF_GUIDANCE,
  filesParameter,
  fromOutcome,
  invalidParameter,
} from "../presentation/format.ts";

const parameters = Type.Object(
  {
    message: Type.String({
      minLength: 1,
      description: "Non-empty material information for your owner.",
    }),
    files: filesParameter(),
  },
  { additionalProperties: false },
);

export const notifyOwner: ToolDef<typeof parameters, ChildToolContext> = {
  name: "notify_owner",
  label: "Notify owner",
  description:
    "Notify your owner about material information when you can continue your assignment. This does not block your assignment or require a reply.",
  promptSnippet: "Send material information to your owner while continuing work",
  promptGuidelines: [FILE_HANDOFF_GUIDANCE],
  parameters,
  executionMode: "sequential",
  async execute(params, ctx, signal) {
    if (params.message.trim() === "")
      return invalidParameter("message", params.message, "a non-empty message for your owner");
    const request: OwnerMessageRequest = {
      text: params.message,
      ...(params.files !== undefined ? { files: params.files } : {}),
    };
    return fromOutcome(await ctx.child.notifyOwner(request, signal), formatQueued);
  },
};

function formatQueued(receipt: { messageId: string; requestId: string }): ToolResult {
  return {
    text: "Notification queued for your owner. Continue your assignment.",
    details: { messageId: receipt.messageId, requestId: receipt.requestId },
  };
}
