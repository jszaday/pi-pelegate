import { bytes, lines, section } from "../fields.ts";

export const evidenceSection = section({
  readMaxBytes: bytes({
    default: 16384,
    minimum: 1024,
    maximum: 1048576,
    description: "Most bytes one read_evidence call returns.",
  }),
  readMaxLines: lines({
    default: 200,
    minimum: 10,
    maximum: 10000,
    description: "Most lines one read_evidence call returns.",
  }),
  continuationReserve: bytes({
    default: 128,
    minimum: 0,
    maximum: 4096,
    description: "Bytes reserved in a read for the continuation hint.",
  }),
  snapshotMaxBytes: bytes({
    default: 1048576,
    minimum: 4096,
    maximum: 16777216,
    description:
      "Largest evidence snapshot stored. The whole of a notice that a Claude Code owner is sent cut is stored up to the 16 MiB a queued notice can have, whatever this is.",
  }),
  totalMaxBytes: bytes({
    default: 268435456,
    minimum: 4096,
    maximum: 4294967296,
    description:
      "Most bytes all evidence snapshots may add up to. Besides the normal retention cleanup, each cleanup removes snapshots of settled or exited mailboxes whose records were delivered, oldest-settled first, until the total fits. Snapshots of running mailboxes, of undelivered records, or unnamed and younger than mailbox.retentionMs are never removed; it reports once when they alone exceed the cap. Never below snapshotMaxBytes.",
  }),
});
