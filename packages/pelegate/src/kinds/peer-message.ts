// Peer to peer: a message_peer text written to the recipient session's inbox (design section 6).
// The shape is frozen in ports/records.ts (PeerMessageRecord).
//
// Decisions:
// - Peers have no run or agent label, so the envelope fields carry the sender's identity:
//   `runId` and `ownerSessionId` hold the sender's pi session id, `scopeId` its scope (its own
//   session id for a top-level session) and `label` its display name. The schema therefore does
//   not apply the agent-envelope uuid and label patterns to these fields; it requires non-empty
//   strings.
// - Records travel in the `inbox` directory of `<dataRoot>/peers/<sessionId>`, sized by the
//   `peers.*` settings, and are delivered through Notifier on the recipient (injection `notify`,
//   recipient `peer`). A processed record is deleted by the peer GC after `mailbox.retentionMs`.

import { Type, type Static } from "typebox";
import type { PeerMessageRecord } from "../ports/records.ts";
import { NonEmpty, Timestamp, Uuid } from "./common.ts";
import type { Assert, Equals, KindDef } from "./contract.ts";

export const PeerMessageSchema = Type.Object(
  {
    version: Type.Literal(1),
    id: Uuid(),
    runId: NonEmpty(),
    ownerSessionId: NonEmpty(),
    scopeId: NonEmpty(),
    label: NonEmpty(),
    terminalId: Type.Optional(NonEmpty()),
    createdAt: Timestamp(),
    kind: Type.Literal("peerMessage"),
    fromSessionId: NonEmpty(),
    fromName: NonEmpty(),
    fromCwd: NonEmpty(),
    toSessionId: NonEmpty(),
    text: NonEmpty(),
  },
  { additionalProperties: false },
);

export type PeerMessageSchemaMatchesPort = Assert<
  Equals<Static<typeof PeerMessageSchema>, PeerMessageRecord>
>;

export const peerMessage: KindDef<"peerMessage"> = {
  name: "peerMessage",
  schema: PeerMessageSchema,
  storage: {
    directory: "inbox",
    prefix: "peer-message",
    sizeLimitKey: "peers.recordMaxBytes",
    bodyLimitKey: "peers.messageMaxBytes",
  },
  delivery: {
    recipient: "peer",
    injection: "notify",
    dedupeById: true,
    ack: "none",
    retention: "processed",
    wake: true,
  },
};
