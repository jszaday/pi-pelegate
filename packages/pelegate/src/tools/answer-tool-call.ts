import { Type } from "typebox";
import { LABEL_PATTERN } from "../kinds/patterns.ts";
import type { ApprovalReceipt } from "../ports/services.ts";
import type { ToolDef } from "../ports/tool.ts";
import {
  fromOutcome,
  invalidParameter,
  NOT_USER_APPROVAL_NOTICE,
  stringEnum,
} from "../presentation/format.ts";

const LABEL_RE = new RegExp(LABEL_PATTERN);
const LABEL_CHOICES =
  "lowercase letters, digits, `_` and `-`, starting with a letter, at most 32 characters";
const DECISIONS = ["approve", "deny", "revoke"] as const;
const SCOPES = ["once", "run"] as const;

const answerParameters = Type.Object(
  {
    agent: Type.String({
      minLength: 1,
      description: "Label of a live agent you directly own.",
    }),
    decision: stringEnum(DECISIONS, {
      description:
        "approve runs the held call as shown, deny refuses it, revoke withdraws a run grant.",
    }),
    approvalId: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Id from the notice or inspect_agent. For approve and deny.",
      }),
    ),
    tool: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Tool whose run grant to withdraw. For revoke.",
      }),
    ),
    reason: Type.Optional(
      Type.String({
        description: "Why; shown to the agent with a denial.",
      }),
    ),
    scope: Type.Optional(
      stringEnum(SCOPES, {
        description:
          "approve only. once (default), or run: the tool, here and below, until this assignment ends.",
      }),
    ),
  },
  { additionalProperties: false },
);

export const answerToolCall: ToolDef<typeof answerParameters> = {
  name: "answer_tool_call",
  label: "answer tool call",
  description:
    "Decide a tool call a direct agent holds for approval: approve, deny with a reason, or revoke a run grant.",
  promptGuidelines: [
    `Read the arguments in the approval notice before approving, and approve only what you would run yourself. What you may not run alone goes to your owner first. ${NOT_USER_APPROVAL_NOTICE} Prefer scope once.`,
  ],
  parameters: answerParameters,
  async execute(params, ctx, signal) {
    if (!LABEL_RE.test(params.agent)) return invalidParameter("agent", params.agent, LABEL_CHOICES);
    return fromOutcome(
      await ctx.services.messaging.answerToolCall(
        {
          agent: params.agent,
          decision: params.decision,
          ...(params.approvalId !== undefined ? { approvalId: params.approvalId } : {}),
          ...(params.tool !== undefined ? { tool: params.tool } : {}),
          ...(params.reason !== undefined ? { reason: params.reason } : {}),
          ...(params.scope !== undefined ? { scope: params.scope } : {}),
        },
        signal,
      ),
      formatAnswered,
    );
  },
};

function formatAnswered(r: ApprovalReceipt) {
  const verb =
    r.decision === "revoke" ? "revoked" : r.decision === "approve" ? "approved" : "denied";
  const lines = [
    r.decision === "revoke"
      ? `Run-scoped grant of ${r.tool} revoked for agent "${r.label}" (record written; the agent applies it when it reads its mailbox).`
      : `Call to ${r.tool} ${verb} for agent "${r.label}" (approval ${r.approvalId}${r.scope !== undefined ? `, scope ${r.scope}` : ""}). The record is written, not yet delivered: the agent applies it when it reads its mailbox, and a call that expired or was interrupted meanwhile refuses it.`,
    ...(r.passedUp ? ["Your own owner approved it first."] : []),
    ...(r.narrowed
      ? [
          `You asked for scope run, but your owner approved this call only, so the scope is once. Later calls to ${r.tool} need its approval again.`,
        ]
      : []),
    `Recorded as the decision of owner agent ${r.decidedBy}; the agent is told so. ${NOT_USER_APPROVAL_NOTICE}`,
  ];
  return {
    text: lines.join("\n"),
    details: {
      label: r.label,
      recordId: r.recordId,
      requestId: r.requestId,
      decision: r.decision,
      tool: r.tool,
      ...(r.approvalId !== undefined ? { approvalId: r.approvalId } : {}),
      ...(r.scope !== undefined ? { scope: r.scope } : {}),
      ...(r.passedUp ? { passedUp: true } : {}),
      ...(r.narrowed ? { narrowed: true } : {}),
      decidedBy: r.decidedBy,
    },
  };
}
