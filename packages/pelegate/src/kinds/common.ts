// Schema fragments shared by every kind: the envelope and attachments.

import { Type } from "typebox";
import { LABEL_PATTERN, SHA256_PATTERN, UUID_PATTERN } from "./patterns.ts";

export const Uuid = () => Type.String({ pattern: UUID_PATTERN });
export const NonEmpty = () => Type.String({ minLength: 1 });
export const Timestamp = () => Type.Integer({ minimum: 0 });

/** Properties of RecordEnvelope, spread into each kind's object schema. */
export const envelopeProperties = {
  version: Type.Literal(1),
  id: Uuid(),
  runId: Uuid(),
  ownerSessionId: NonEmpty(),
  scopeId: NonEmpty(),
  label: Type.String({ pattern: LABEL_PATTERN }),
  terminalId: Type.Optional(NonEmpty()),
  createdAt: Timestamp(),
};

export const ResultBindingSchema = Type.Object(
  { ref: NonEmpty(), canonicalRef: NonEmpty() },
  { additionalProperties: false },
);

export const AttachmentSchema = Type.Union([
  Type.Object(
    {
      type: Type.Literal("file"),
      evidenceId: NonEmpty(),
      name: NonEmpty(),
      sha256: Type.String({ pattern: SHA256_PATTERN }),
      bytes: Type.Integer({ minimum: 0 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal("inline"),
      name: NonEmpty(),
      sha256: Type.String({ pattern: SHA256_PATTERN }),
      content: Type.String(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal("result"), binding: ResultBindingSchema },
    { additionalProperties: false },
  ),
]);

export const Attachments = () => Type.Optional(Type.Array(AttachmentSchema));

export const ContextUsageSchema = Type.Object(
  {
    tokens: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    contextWindow: Type.Integer({ minimum: 0 }),
    percent: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  },
  { additionalProperties: false },
);
