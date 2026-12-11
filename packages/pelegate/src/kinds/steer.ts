// Owner to child: cooperative change of direction for the active request (steer_agent).
// Shape ported from pi-herdsman mailbox.ts RequestRecord (kind "steer"); see ports/records.ts.

import { Type, type Static } from "typebox";
import type { SteerRecord } from "../ports/records.ts";
import { Attachments, envelopeProperties, NonEmpty, Uuid } from "./common.ts";
import type { Assert, Equals, KindDef } from "./contract.ts";

export const SteerSchema = Type.Object(
  {
    ...envelopeProperties,
    kind: Type.Literal("steer"),
    requestId: Uuid(),
    text: NonEmpty(),
    attachments: Attachments(),
  },
  { additionalProperties: false },
);

export type SteerSchemaMatchesPort = Assert<Equals<Static<typeof SteerSchema>, SteerRecord>>;

export const steer: KindDef<"steer"> = {
  name: "steer",
  schema: SteerSchema,
  storage: {
    directory: "to-child",
    prefix: "steer",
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
