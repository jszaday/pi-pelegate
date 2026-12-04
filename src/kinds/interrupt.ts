// Owner to child: cancel the current operation and continue with replacement direction
// (interrupt_agent). hc's terminal.interrupt is the primary mechanism (design section 4.5); the
// child uses this record to continue the assignment and for its own bookkeeping.
// Shape ported from pi-herdsman mailbox.ts RequestRecord (kind "interrupt"); see ports/records.ts.

import { Type, type Static } from "typebox";
import type { InterruptRecord } from "../ports/records.ts";
import { Attachments, envelopeProperties, NonEmpty, Uuid } from "./common.ts";
import type { Assert, Equals, KindDef } from "./contract.ts";

export const InterruptSchema = Type.Object(
  {
    ...envelopeProperties,
    kind: Type.Literal("interrupt"),
    requestId: Uuid(),
    text: NonEmpty(),
    attachments: Attachments(),
  },
  { additionalProperties: false },
);

export type InterruptSchemaMatchesPort = Assert<
  Equals<Static<typeof InterruptSchema>, InterruptRecord>
>;

export const interrupt: KindDef<"interrupt"> = {
  name: "interrupt",
  schema: InterruptSchema,
  storage: {
    directory: "to-child",
    prefix: "interrupt",
    sizeLimitKey: "mailbox.protocolLimitBytes",
    bodyLimitKey: "mailbox.payloadLimitBytes",
  },
  delivery: {
    recipient: "child",
    injection: "interrupt",
    dedupeById: true,
    ack: "state",
    retention: "processed",
    wake: true,
  },
};
