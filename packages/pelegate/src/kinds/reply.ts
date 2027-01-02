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
 * Decision (#545): a reply is injected as a new prompt, not a steer, because await_owner is the
 * final tool call of its turn, so the child is idle when the reply arrives. When the child has
 * moved on and is busy, the reply is held unmarked in the mailbox until the session is idle, kept
 * on purpose: a steer would only help between tool calls, not during a long wait, and it would blur
 * the reply's meaning (it answers a question). The owner reaches a busy child sooner only with
 * interrupt_agent; the handoff attention notice offers both steer_agent and interrupt_agent with
 * their costs.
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
    injection: "prompt",
    dedupeById: true,
    ack: "state",
    retention: "processed",
    wake: true,
  },
};
