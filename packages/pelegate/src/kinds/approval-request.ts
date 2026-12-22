// Child to owner: a tool call held for the owner's decision (#235). Retained until collected, like
// `ask`: answer_tool_call checks the answer against the request.

import { Type, type Static } from "typebox";
import type { ApprovalRequestRecord } from "../ports/records.ts";
import { envelopeProperties, NonEmpty, Timestamp, Uuid } from "./common.ts";
import type { Assert, Equals, KindDef } from "./contract.ts";

export const ApprovalRequestSchema = Type.Object(
  {
    ...envelopeProperties,
    kind: Type.Literal("approvalRequest"),
    requestId: Uuid(),
    toolName: NonEmpty(),
    args: Type.Record(Type.String(), Type.Unknown()),
    onBehalfOf: Type.Optional(
      Type.Object(
        { agent: NonEmpty(), definition: NonEmpty(), cwd: NonEmpty() },
        { additionalProperties: false },
      ),
    ),
    expiresAt: Timestamp(),
  },
  { additionalProperties: false },
);

export type ApprovalRequestSchemaMatchesPort = Assert<
  Equals<Static<typeof ApprovalRequestSchema>, ApprovalRequestRecord>
>;

export const approvalRequest: KindDef<"approvalRequest"> = {
  name: "approvalRequest",
  schema: ApprovalRequestSchema,
  storage: {
    directory: "to-owner",
    prefix: "approval-request",
    sizeLimitKey: "mailbox.protocolLimitBytes",
  },
  delivery: {
    recipient: "owner",
    injection: "notify",
    dedupeById: true,
    ack: "none",
    retention: "collected",
    wake: true,
  },
};
