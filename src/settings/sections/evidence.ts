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
    description: "Largest evidence snapshot stored.",
  }),
});
