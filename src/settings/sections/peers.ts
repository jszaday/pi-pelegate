import { bool, bytes, ms, section } from "../fields.ts";

export const peersSection = section({
  enabled: bool({
    default: true,
    description: "Enable list_peers and message_peer.",
    po: true,
  }),
  messageMaxBytes: bytes({
    default: 8192,
    minimum: 256,
    maximum: 1048576,
    description: "Largest peer message text. Must not exceed recordMaxBytes.",
  }),
  bodyMaxBytes: bytes({
    default: 1048576,
    minimum: 4096,
    maximum: 16777216,
    description:
      "Largest peer message body including attachments. Must not exceed mailbox.protocolLimitBytes.",
  }),
  recordMaxBytes: bytes({
    default: 32768,
    minimum: 1024,
    maximum: 1048576,
    description: "Largest peer record file.",
  }),
  deadInboxGraceMs: ms({
    default: 600000,
    minimum: 60000,
    maximum: 31536000000,
    description:
      "How long the inbox of a session with no live labelled terminal is kept after its last write before cleanup removes it. Covers a peer that is starting up or was briefly unlabelled.",
  }),
});
