// Child to owner: an await_owner question. At most one is pending per agent.
// Shape ported from pi-herdsman mailbox.ts AskRecord; see ports/records.ts.

import { Type, type Static } from "typebox";
import type { AskRecord } from "../ports/records.ts";
import { Attachments, envelopeProperties, NonEmpty, Uuid } from "./common.ts";
import type { Assert, Equals, KindDef } from "./contract.ts";

export const AskSchema = Type.Object(
  {
    ...envelopeProperties,
    kind: Type.Literal("ask"),
    requestId: Uuid(),
    piSessionId: NonEmpty(),
    question: NonEmpty(),
    attachments: Attachments(),
  },
  { additionalProperties: false },
);

export type AskSchemaMatchesPort = Assert<Equals<Static<typeof AskSchema>, AskRecord>>;

/** Retained until collected: reply_agent checks the reply against the pending ask. */
export const ask: KindDef<"ask"> = {
  name: "ask",
  schema: AskSchema,
  storage: {
    directory: "to-owner",
    prefix: "ask",
    sizeLimitKey: "mailbox.protocolLimitBytes",
    bodyLimitKey: "mailbox.payloadLimitBytes",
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
