import { bytes, count, ms, section } from "../fields.ts";

export const mailboxSection = section({
  payloadLimitBytes: bytes({
    default: 131072,
    minimum: 1024,
    maximum: 1048576,
    description: "Largest message body in a mailbox record. Must not exceed protocolLimitBytes.",
  }),
  inlineAttachmentLimitBytes: bytes({
    default: 131072,
    minimum: 1024,
    maximum: 1048576,
    description: "Largest attachment stored inline in a record instead of as evidence.",
  }),
  protocolLimitBytes: bytes({
    default: 1048576,
    minimum: 65536,
    maximum: 16777216,
    description: "Largest mailbox record file read or written.",
  }),
  bootstrapLimitBytes: bytes({
    default: 65536,
    minimum: 4096,
    maximum: 1048576,
    description: "Largest bootstrap file a child reads at startup.",
  }),
  stateLimitBytes: bytes({
    default: 65536,
    minimum: 4096,
    maximum: 1048576,
    description: "Largest state.json file a mailbox keeps. Replaces herdsman's fixed state limit.",
  }),
  startupLimitBytes: bytes({
    default: 2048,
    minimum: 512,
    maximum: 65536,
    description: "Largest startup.json outcome file a mailbox keeps.",
  }),
  processedIdLimit: count({
    default: 4096,
    minimum: 64,
    maximum: 1048576,
    description:
      "Most processed record ids remembered per recipient side for at-least-once dedupe; the oldest are forgotten first.",
  }),
  issueLimit: count({
    default: 64,
    minimum: 1,
    maximum: 4096,
    description: "Most issues reported from one mailbox scan.",
  }),
  fanInMaxBytes: bytes({
    default: 262144,
    minimum: 4096,
    maximum: 16777216,
    description: "Byte budget when merging several records into one delivery.",
  }),
  fanInScanLimit: count({
    default: 32,
    minimum: 1,
    maximum: 1024,
    description: "Most records examined per fan-in pass.",
  }),
  watchFallbackPollMs: ms({
    default: 1000,
    minimum: 50,
    maximum: 60000,
    description:
      "Base interval of the backstop poll that runs alongside filesystem watching and is the only detector where watching is unavailable. While nothing changes the interval doubles up to mailbox.watchFallbackPollMaxMs, and a change returns it to this value. Also the fixed interval at which an owner reading the change journal polls it, with no back-off.",
  }),
  watchFallbackPollMaxMs: ms({
    default: 10000,
    minimum: 50,
    maximum: 60000,
    description:
      "Longest interval the backstop poll backs off to while nothing changes (raised to mailbox.watchFallbackPollMs if lower). The poll keeps its base interval while filesystem watching is unavailable or has failed, and backs off again once a poll tick watches the directory again.",
  }),
  rootRelistMaxMs: ms({
    default: 60000,
    minimum: 0,
    maximum: 3600000,
    description:
      "Longest time the watch poll reuses its list of the mailbox root while the root's modification time and inode are unchanged and older than the timestamp granularity. A directory entry added or removed without a visible timestamp change (a file system or an attribute cache that hides it, such as NFS) is seen at the latest after this long plus one poll interval. 0 lists the root on every poll.",
  }),
  stateCacheMaxMs: ms({
    default: 60000,
    minimum: 0,
    maximum: 3600000,
    description:
      "Longest time a read that asks for the cache (the owner status scan and the child presentation pulse) reuses a parsed state.json whose modification time, change time, size and inode are unchanged and old enough to be trusted. Bounds how late a write another host makes without a visible timestamp change (NFS) shows there; every other read is fresh. 0 reads every time.",
  }),
  scopeIndexLimitBytes: bytes({
    default: 4194304,
    minimum: 65536,
    maximum: 67108864,
    description:
      "Largest mailbox scope index file read. The index is a cache of which scope each mailbox directory belongs to, so a larger or unreadable file is ignored and rebuilt, and an index that would grow past this is not written.",
  }),
  noticeCoalesceMs: ms({
    default: 500,
    minimum: 0,
    maximum: 10000,
    description:
      "Owner notices that arrive within this window are injected as one message. 0 disables coalescing.",
  }),
  gcIntervalMs: ms({
    default: 3600000,
    minimum: 60000,
    maximum: 86400000,
    description: "Interval of the periodic retention cleanup of settled mailboxes and evidence.",
  }),
  gcBatchSize: count({
    default: 5,
    minimum: 1,
    maximum: 10000,
    description:
      "Mailboxes the retention scans list or read before they give the event loop a turn, so a large store never freezes the session for long. Removals take a turn each, whatever this is, and so does each inbox of the peer cleanup.",
  }),
  retentionMs: ms({
    default: 604800000,
    minimum: 3600000,
    maximum: 31536000000,
    description: "How long settled mailboxes and their evidence are kept before cleanup.",
  }),
  resultInjectMaxBytes: bytes({
    default: 16384,
    minimum: 1024,
    maximum: 1048576,
    description:
      "Most bytes of one child result injected into the owner's context. The rest stays in the result record and is read with read_evidence on its result ref.",
  }),
  deliveryRetryMs: ms({
    default: 2000,
    minimum: 100,
    maximum: 60000,
    description:
      "Delay before the owner watcher retries a notice that pi rejected, or that failed to be recorded as processed.",
  }),
  deliveryMaxAttempts: count({
    default: 5,
    minimum: 1,
    maximum: 100,
    description:
      "Timed retries of one rejected notice before the owner is alerted and the retry timer stops. The notice stays unprocessed and is tried again on the next mailbox change or restart.",
  }),
  dialogDeferMaxMs: ms({
    default: 300000,
    minimum: 1000,
    maximum: 3600000,
    description:
      "Longest the pi notifier holds owner notices back while a pi dialog is open, so a notice never answers or hides a pending question. After this the notices are delivered anyway, in case the dialog-closed event was lost.",
  }),
  runStartConfirmMs: ms({
    default: 60000,
    minimum: 1000,
    maximum: 3600000,
    description:
      "Longest the pi notifier waits for pi to start the run that a notice sent to an idle owner triggers, only while the session is idle: a busy session is checked again after each wait. If pi has not started it by then (for example a model or session error at turn start), the notice counts as failed and is sent again instead of being marked processed.",
  }),
  childRetryMs: ms({
    default: 250,
    minimum: 50,
    maximum: 60000,
    description:
      "Delay before a child retries a mailbox write or an injection that failed or found the session busy (result, state, interrupt continuation, held records).",
  }),
  resultWriteMaxAttempts: count({
    default: 20,
    minimum: 1,
    maximum: 1000,
    description:
      "Most attempts a child makes to write its result record. After that the failure is recorded in the agent state (resultError) and the owner must stop the agent.",
  }),
  resultInlineMaxBytes: bytes({
    default: 65536,
    minimum: 1024,
    maximum: 1048576,
    description:
      "Largest final assistant text a child puts in its result record. Longer text is cut and the full text is stored as evidence. Never above payloadLimitBytes.",
  }),
  errorTextMaxBytes: bytes({
    default: 512,
    minimum: 64,
    maximum: 8192,
    description:
      "Longest error text a child writes into a startup outcome or a failed result; longer text is cut with a marker. Also bounds the running background task list a child names in its nudge and in a result.",
  }),
});
