// Child to owner: the settled outcome of one request, delivered as `result:<label>#<n>`.
// Shape ported from pi-herdsman mailbox.ts ResultRecord; see ports/records.ts.

import { Type, type Static } from "typebox";
import type { ResultRecord } from "../ports/records.ts";
import {
  Attachments,
  ContextUsageSchema,
  envelopeProperties,
  NonEmpty,
  Timestamp,
  Uuid,
} from "./common.ts";
import type { Assert, Equals, KindDef } from "./contract.ts";

export const ResultSchema = Type.Object(
  {
    ...envelopeProperties,
    kind: Type.Literal("result"),
    requestId: Uuid(),
    piSessionId: NonEmpty(),
    outcome: Type.Union([
      Type.Literal("completed"),
      Type.Literal("failed"),
      Type.Literal("interrupted"),
      Type.Literal("exited"),
    ]),
    text: Type.Optional(Type.String()),
    error: Type.Optional(
      Type.Object(
        {
          code: Type.Union([
            Type.Literal("empty_result"),
            Type.Literal("execution_error"),
            Type.Literal("result_too_large"),
            Type.Literal("write_failure"),
            Type.Literal("aborted"),
          ]),
          message: NonEmpty(),
        },
        { additionalProperties: false },
      ),
    ),
    attachments: Attachments(),
    contextUsage: Type.Optional(ContextUsageSchema),
    runningTasks: Type.Optional(
      Type.Array(
        Type.Object(
          {
            id: NonEmpty(),
            command: Type.String(),
            description: Type.Optional(Type.String()),
          },
          { additionalProperties: false },
        ),
      ),
    ),
    runningTasksOmitted: Type.Optional(Type.Integer({ minimum: 1 })),
    runningAgents: Type.Optional(Type.Array(NonEmpty())),
    runningAgentsOmitted: Type.Optional(Type.Integer({ minimum: 1 })),
    completedAt: Timestamp(),
  },
  { additionalProperties: false },
);

export type ResultSchemaMatchesPort = Assert<Equals<Static<typeof ResultSchema>, ResultRecord>>;

/**
 * Decision: the `<n>` in `result:<label>#<n>` is this record's sequence number in the mailbox's
 * `to-owner` direction, so result refs are stable and need no separate counter. Retained until the
 * mailbox is collected, so refs stay readable by read_evidence and resume_agent.
 */
export const result: KindDef<"result"> = {
  name: "result",
  schema: ResultSchema,
  storage: {
    directory: "to-owner",
    prefix: "result",
    sizeLimitKey: "mailbox.protocolLimitBytes",
    bodyLimitKey: "mailbox.payloadLimitBytes",
    onePerRequest: true,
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
