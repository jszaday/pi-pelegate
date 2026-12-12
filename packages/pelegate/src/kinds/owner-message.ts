// Child to owner: a notify_owner message; no reply expected.
// Shape ported from pi-herdsman mailbox.ts OwnerMessageRecord; see ports/records.ts.

import { Type, type Static } from "typebox";
import type { OwnerMessageRecord } from "../ports/records.ts";
import { Attachments, envelopeProperties, NonEmpty, Uuid } from "./common.ts";
import type { Assert, Equals, KindDef } from "./contract.ts";

export const OwnerMessageSchema = Type.Object(
  {
    ...envelopeProperties,
    kind: Type.Literal("ownerMessage"),
    requestId: Uuid(),
    piSessionId: NonEmpty(),
    text: NonEmpty(),
    attachments: Attachments(),
  },
  { additionalProperties: false },
);

export type OwnerMessageSchemaMatchesPort = Assert<
  Equals<Static<typeof OwnerMessageSchema>, OwnerMessageRecord>
>;

export const ownerMessage: KindDef<"ownerMessage"> = {
  name: "ownerMessage",
  schema: OwnerMessageSchema,
  storage: {
    directory: "to-owner",
    prefix: "owner-message",
    sizeLimitKey: "mailbox.protocolLimitBytes",
    bodyLimitKey: "mailbox.payloadLimitBytes",
  },
  delivery: {
    recipient: "owner",
    injection: "notify",
    dedupeById: true,
    ack: "none",
    retention: "processed",
    wake: true,
  },
};
