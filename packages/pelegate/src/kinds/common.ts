// Schema fragments shared by every kind: the envelope, attachments and id formats.

import { Type } from "typebox";

/** Lowercase canonical UUID, as IdGen.uuid() produces, without anchors. */
export const UUID_BODY = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const UUID_PATTERN = `^${UUID_BODY}$`;

/** Agent label, as in herdsman's AGENT_LABEL_PATTERN. */
export const LABEL_PATTERN = "^[a-z][a-z0-9_-]{0,31}$";

/** Hex sha256 digest. */
export const SHA256_PATTERN = "^[0-9a-f]{64}$";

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
