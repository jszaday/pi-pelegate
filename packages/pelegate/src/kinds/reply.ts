// Owner to child: the answer to the pending await_owner question (reply_agent).
// Shape ported from pi-herdsman mailbox.ts RequestRecord (kind "reply"); see ports/records.ts.

import { Type, type Static } from "typebox";
import type { ReplyRecord } from "../ports/records.ts";
import { Attachments, envelopeProperties, NonEmpty, Uuid } from "./common.ts";
import type { Assert, Equals, KindDef } from "./contract.ts";

export const ReplySchema = Type.Object(
  {
    ...envelopeProperties,
    kind: Type.Literal("reply"),
    requestId: Uuid(),
    askId: Uuid(),
    text: NonEmpty(),
    attachments: Attachments(),
  },
  { additionalProperties: false },
);

export type ReplySchemaMatchesPort = Assert<Equals<Static<typeof ReplySchema>, ReplyRecord>>;

/**
 * Decision (#545): a reply is injected as a steer, not a prompt. A prompt is held, unmarked, while
 * the child is busy, so a reply sent after the child moved on reached it only when the run ended —
 * the reported case — and it blocked every steer sent after it (delivery stops at the first held
 * record). A steer is accepted at once and reaches the child at the next steering boundary, and an
 * injection emits pi-bg:wake, which ends a bg_wait early. To an idle child a steer still starts a
 * new turn. interrupt_agent remains the only way to reach a child stuck in a long-running tool call.
 */
export const reply: KindDef<"reply"> = {
  name: "reply",
  schema: ReplySchema,
  storage: {
    directory: "to-child",
    prefix: "reply",
    sizeLimitKey: "mailbox.protocolLimitBytes",
    bodyLimitKey: "mailbox.payloadLimitBytes",
  },
  delivery: {
    recipient: "child",
    injection: "steer",
    dedupeById: true,
    ack: "state",
    retention: "processed",
    wake: true,
  },
};
