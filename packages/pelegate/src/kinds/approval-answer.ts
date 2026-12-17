// Owner to child: the decision on a held tool call, or the withdrawal of a run-scoped grant (#235).

import { Type, type Static } from "typebox";
import type { ApprovalAnswerRecord } from "../ports/records.ts";
import { envelopeProperties, NonEmpty, Uuid } from "./common.ts";
import type { Assert, Equals, KindDef } from "./contract.ts";

export const ApprovalAnswerSchema = Type.Object(
  {
    ...envelopeProperties,
    kind: Type.Literal("approvalAnswer"),
    requestId: Uuid(),
    decision: Type.Union([Type.Literal("approve"), Type.Literal("deny"), Type.Literal("revoke")]),
    approvalId: Type.Optional(Uuid()),
    toolName: Type.Optional(NonEmpty()),
    reason: Type.Optional(Type.String()),
    scope: Type.Optional(Type.Union([Type.Literal("once"), Type.Literal("run")])),
    decidedBy: NonEmpty(),
  },
  { additionalProperties: false },
);

export type ApprovalAnswerSchemaMatchesPort = Assert<
  Equals<Static<typeof ApprovalAnswerSchema>, ApprovalAnswerRecord>
>;

/**
 * Decision: injection `answer`. The record resolves a wait inside the child process (a held tool
 * call) and is never injected into the session, so it is not held behind an earlier prompt-type
 * record (core/delivery.ts).
 */
export const approvalAnswer: KindDef<"approvalAnswer"> = {
  name: "approvalAnswer",
  schema: ApprovalAnswerSchema,
  storage: {
    directory: "to-child",
    prefix: "approval-answer",
    sizeLimitKey: "mailbox.protocolLimitBytes",
  },
  delivery: {
    recipient: "child",
    injection: "answer",
    dedupeById: true,
    ack: "state",
    retention: "processed",
    wake: false,
  },
};
