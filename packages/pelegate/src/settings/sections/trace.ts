import { bool, bytes, count, ms, section } from "../fields.ts";

// Keys and first values are decided in docs/design-trace.md section 8; the rules between them are
// CONSTRAINTS in ../schema.ts. No key is project-overridable (section 5).
export const traceSection = section({
  enabled: bool({
    default: false,
    description:
      "Record what each agent process does and how long it takes, in files under the data root that only you can read; agents launched from this session record too, nothing is sent anywhere, and a project cannot turn it on.",
  }),
  flushMs: ms({
    default: 1000,
    minimum: 100,
    maximum: 60000,
    description:
      "Longest a finished operation normally waits before it is written to disk, so a killed process loses about this much of its most recent activity.",
  }),
  batchMax: count({
    default: 256,
    minimum: 16,
    maximum: 512,
    description:
      "Number of waiting records that starts a write early, and the most one write takes; must not exceed trace.bufferMax.",
  }),
  bufferMax: count({
    default: 2048,
    minimum: 16,
    maximum: 65536,
    description:
      "Most records held in memory while writing is slow or failing; further ones are dropped and counted.",
  }),
  fileMaxBytes: bytes({
    default: 262144,
    minimum: 16384,
    maximum: 16777216,
    description: "Size at which a process starts its next trace file.",
  }),
  filesPerProcess: count({
    default: 4,
    minimum: 2,
    maximum: 64,
    description:
      "Trace files each process keeps; starting one more deletes its oldest, and with it the oldest history.",
  }),
  totalMaxBytes: bytes({
    default: 67108864,
    minimum: 1048576,
    maximum: 4294967296,
    description:
      "Size the cleanup trims the live trace files to, oldest first, though it spares each process's newest file until trace.maxAgeMs; must be at least trace.fileMaxBytes times trace.filesPerProcess.",
  }),
  maxAgeMs: ms({
    default: 86400000,
    minimum: 3600000,
    maximum: 604800000,
    description:
      "Age at which the cleanup deletes live trace files and leftovers, while kept windows stay until you clear them; must exceed trace.sweepMs.",
  }),
  sweepMs: ms({
    default: 600000,
    minimum: 60000,
    maximum: 3600000,
    description:
      "A recording process that starts a new file also cleans up old trace files if the last cleanup is older than this.",
  }),
  keptMax: count({
    default: 5,
    minimum: 1,
    maximum: 100,
    description:
      "Once this many windows are kept, keeping another is refused until you run `pelegate trace clear`; none is deleted to make room.",
  }),
  keepPasses: count({
    default: 5,
    minimum: 1,
    maximum: 100,
    description:
      "Most times keeping a window looks through the live files for new ones before its final look.",
  }),
  keepMarginMs: ms({
    default: 500,
    minimum: 0,
    maximum: 60000,
    description:
      "Time keeping a window waits beyond trace.flushMs before its last look, to include processes that started meanwhile.",
  }),
  readMaxBytes: bytes({
    default: 1048576,
    minimum: 524288,
    maximum: 33554432,
    description:
      "Largest trace file that is read when a trace is shown or exported; must be at least 256 KiB above trace.fileMaxBytes, so that a full file is still read.",
  }),
  retryMs: ms({
    default: 1000,
    minimum: 100,
    maximum: 600000,
    description:
      "After a failed write its records are lost and counted, and the next write is tried after this long.",
  }),
  bootToleranceMs: ms({
    default: 2000,
    minimum: 0,
    maximum: 60000,
    description:
      "Where the system reports no boot id, clock readings of one host that agree within this are treated as from the same boot, so its processes are ordered precisely rather than by wall-clock time.",
  }),
});
