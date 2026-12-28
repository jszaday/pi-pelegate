import { bool, bytes, ms, section } from "../fields.ts";

export function peerLabelRetryIntervalMs(gcIntervalMs: number, deadInboxGraceMs: number): number {
  return Math.min(gcIntervalMs, Math.max(1, deadInboxGraceMs / 2));
}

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
      "How long the inbox of a session with no live labelled terminal is kept after its last write before cleanup removes it, when that session ran under the same hc core as the cleanup. Covers a peer that is starting up or was briefly unlabelled; a session renews its labels at least twice in this time, and every mailbox.gcIntervalMs if that is shorter. An inbox of another core, or of an unknown one, is kept for mailbox.retentionMs, because this core cannot tell whether its session is alive.",
  }),
  futureTimestampToleranceMs: ms({
    default: 604800000,
    minimum: 0,
    maximum: 31536000000,
    description:
      "How far ahead of this machine's clock a peer message's createdAt or an inbox's file mtime may be and still be trusted by cleanup. A timestamp further ahead (a sender or backup with a broken clock) is ignored, so it can neither keep a processed message nor a dead inbox forever. Within the tolerance it counts as written, so a modest clock skew never collects early.",
  }),
});
