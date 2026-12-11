// Owner to child: a new assignment. Its `id` is the request id the other kinds correlate to.
// Shape ported from pi-herdsman mailbox.ts RequestRecord (kind "task"); see ports/records.ts.

import { Type, type Static } from "typebox";
import type { RequestRecord } from "../ports/records.ts";
import { Attachments, envelopeProperties, NonEmpty } from "./common.ts";
import type { Assert, Equals, KindDef } from "./contract.ts";

export const RequestSchema = Type.Object(
  {
    ...envelopeProperties,
    kind: Type.Literal("request"),
    text: NonEmpty(),
    attachments: Attachments(),
  },
  { additionalProperties: false },
);

export type RequestSchemaMatchesPort = Assert<Equals<Static<typeof RequestSchema>, RequestRecord>>;

export const request: KindDef<"request"> = {
  name: "request",
  schema: RequestSchema,
  storage: {
    directory: "to-child",
    prefix: "request",
    sizeLimitKey: "mailbox.protocolLimitBytes",
    bodyLimitKey: "mailbox.payloadLimitBytes",
  },
  delivery: {
    recipient: "child",
    injection: "prompt",
    dedupeById: true,
    ack: "state",
    retention: "collected",
    wake: true,
  },
};
