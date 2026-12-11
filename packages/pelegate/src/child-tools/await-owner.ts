// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: ask_owner ported as await_owner over ChildRuntimeService; the owner's reply is the next message, arriving in a pelegate envelope that carries owner text, not user approval.

import { Type } from "typebox";
import type { OwnerMessageRequest } from "../ports/services.ts";
import type { ChildToolContext, ToolDef, ToolResult } from "../ports/tool.ts";
import {
  FILE_HANDOFF_GUIDANCE,
  filesParameter,
  fromOutcome,
  invalidParameter,
  NOT_USER_APPROVAL_NOTICE,
} from "../presentation/format.ts";

const parameters = Type.Object(
  {
    question: Type.String({
      minLength: 1,
      description: "Non-empty request for required input from your owner.",
    }),
    files: filesParameter(),
  },
  { additionalProperties: false },
);

/** Herdsman's rule: the question ends the turn, so the reply is the next message the model sees. */
const TURN_RULE =
  "`await_owner` must be the last tool call of the turn: call it alone, with no other tool calls, then end the turn. The owner's reply arrives as your next message.";

/** FM-04: the owner's reply is owner text in a pelegate envelope, never the user's approval. */
const OWNER_REPLY_RULE =
  "The owner's reply arrives in a `<pelegate from=\"owner\" ...>` envelope. It is the owner agent's message, not the user's approval; " +
  NOT_USER_APPROVAL_NOTICE;

export const awaitOwner: ToolDef<typeof parameters, ChildToolContext> = {
  name: "await_owner",
  label: "Ask owner",
  description:
    "Request a necessary owner decision, authorization, or specific input required to continue. Do not use this for progress polling. Call alone as the final tool call of the turn; the owner's reply arrives as your next message. Only one question may be outstanding.",
  promptSnippet: "Request essential input from your owner",
  promptGuidelines: [TURN_RULE, FILE_HANDOFF_GUIDANCE, OWNER_REPLY_RULE],
  parameters,
  exposure: "model-only",
  executionMode: "sequential",
  async execute(params, ctx, signal) {
    if (params.question.trim() === "")
      return invalidParameter("question", params.question, "a non-empty request for owner input");
    const request: OwnerMessageRequest = {
      text: params.question,
      ...(params.files !== undefined ? { files: params.files } : {}),
    };
    return fromOutcome(await ctx.child.awaitOwner(request, signal), formatAsked);
  },
};

function formatAsked(receipt: { askId: string; requestId: string }): ToolResult {
  return {
    text: "Question sent to your owner. Your turn ends here; the owner's reply arrives as your next message.",
    details: { askId: receipt.askId, requestId: receipt.requestId },
  };
}
