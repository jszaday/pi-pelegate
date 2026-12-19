import { Type } from "typebox";
import { bytes, count, ms, section } from "../fields.ts";

/**
 * What the journal does in this session. `journal` (the default): the owner discovers changes from
 * notices, with the reconcile scan as the backstop, and alerts its user when a process that does not
 * announce (an older build) writes to the data root (docs/design-mailbox-journal.md section 7.2).
 * `scan` and `shadow` are temporary escape hatches: `scan` creates no journal file and discovers by
 * the store watch and poll; `shadow` announces and compares notices with that walk.
 */
// TODO(#320): `scan` and `shadow` are escape hatches for the transition to the journal; remove them,
// and the code paths they keep, a version or two after `journal` ships.
export const JOURNAL_MODES = ["scan", "shadow", "journal"] as const;
/** The modes in which the owner discovers changes from notices. */
export const readsNotices = (mode: JournalMode): boolean => mode === "journal";
export type JournalMode = (typeof JOURNAL_MODES)[number];

// Defaults, bounds and the cross-field rules are decided in docs/design-mailbox-journal.md
// sections 10 and 12.8; the rules are CONSTRAINTS in ../schema.ts. `retryMs` and
// `appendAttempts` are the additions of slice 6 (#254), recorded in docs/design.md;
// `statsRetentionMs` is the addition of #270, `wakeMinIntervalMs` that of #310 and
// `foreignSeriesRetentionMs` that of #256.
export const journalSection = section({
  mode: Type.Unsafe<JournalMode>({
    type: "string",
    enum: [...JOURNAL_MODES],
    default: "journal",
    description:
      'How sessions use the mailbox change journal. "journal" (default): every store write is announced by a notice appended just after the write returns, and an owner discovers changes from the notices, re-reading only the mailboxes they name, with a reconcile scan every journal.reconcileMs as the backstop. Older pelegate versions, which do not announce, are not supported on a shared data root: their writes are found only by the reconcile scan, and an owner that sees one alerts its user, naming the agent, once until journal.quietWindowMs passes with none. While the journal cannot be followed (its marker unreadable, not ready or of another major version) an owner discovers by the reconcile scan alone, and alerts once the stretch lasts journal.reconcileMs. "scan" and "shadow" are temporary escape hatches, to be removed: "scan" creates and writes no journal file and discovers by the store watch and poll; "shadow" announces every write and the owner compares notices with that walk, recording agreement counters, and acts on none. In every mode a delegated agent follows its owner\'s value.',
  }),
  retryMs: ms({
    default: 60000,
    minimum: 1000,
    maximum: 3600000,
    description:
      "After a journal failure (unwritable data root, full disk, a migration held by another host) no series is opened and no notice is written for this long; store writes carry on and are not announced meanwhile. Between retries the only journal file-system call is a refresh of the failed series' presence record every journal.registryRefreshMs, so other sessions keep reading its dropped-notice count: a synchronous atomic write (create, write, fsync, rename, directory fsync) on the same file system that just failed, which can block the session on a slow disk. Then a fresh series is opened and notices resume.",
  }),
  appendAttempts: count({
    default: 2,
    minimum: 1,
    maximum: 5,
    description:
      "Times a writer appends one notice frame before giving up on it. A short write leaves a torn prefix that readers skip, and each retry appends the whole frame again.",
  }),
  queueMaxNotices: count({
    default: 1024,
    minimum: 16,
    maximum: 65536,
    description:
      "Notices a session holds between a store write and the journal append, which runs just after the write returns, off its path. When the queue is full new notices are dropped (counted); one warning is logged per episode, which starts when the queue first fills and ends when a drain appends notices again; the reconcile scan still finds the change. The default is a burst of about a thousand writes within one event-loop turn; each queued notice is a few hundred bytes.",
  }),
  reconcileMs: ms({
    default: 60000,
    minimum: 5000,
    maximum: 3600000,
    description:
      "Interval of the reconcile scan in journal mode: the scoped scan with a forced listing of the mailbox root, which bounds how late a change an older build made, or a lost notice, is found. Also bounds how late a notice may be re-read after a gap. On a network mount add the client's directory-attribute cache window (30 to 60 s).",
  }),
  segmentMaxBytes: bytes({
    default: 1048576,
    minimum: 65536,
    maximum: 67108864,
    description:
      "Size at which a journal writer starts its next segment. A busy series writes about 50 bytes a second, so 1 MiB lasts hours; the cost of a tail read does not depend on this. Must hold a segment header and one full frame twice over (see journal.frameMaxBytes).",
  }),
  retainedSegments: count({
    default: 2,
    minimum: 2,
    maximum: 64,
    description:
      "Segments a writer keeps per series, the current one included. The minimum is 2 because a reader drains the old segment after it sees the next. A reader that slept past the retained segments sees a gap and runs the reconcile scan.",
  }),
  segmentRetentionMs: ms({
    default: 600000,
    minimum: 60000,
    maximum: 604800000,
    description:
      "How long a dead series' newest segment is kept before the retention sweep removes the series. Raised to twice journal.reconcileMs if lower, so a reader that lagged by a whole reconcile interval still finds its segment.",
  }),
  foreignSeriesRetentionMs: ms({
    default: 86400000,
    minimum: 3600000,
    maximum: 7776000000,
    description:
      "How long a series of another host identifier is kept, after its presence record was last refreshed and its newest segment last written, before the retention sweep removes it. A writer on another host cannot be proven dead from here, so its series only ages out: a live writer refreshes its record every journal.registryRefreshMs, and one that comes back after this long opens a new series at its next refresh or rotation; the notices it wrote meanwhile reach no reader, and the periodic reconcile scan (journal.reconcileMs) finds their changes. Until then every reader lists each dead host's directory on every poll. Raised to journal.segmentRetentionMs if lower.",
  }),
  frameMaxBytes: bytes({
    default: 4096,
    minimum: 1024,
    maximum: 16384,
    description:
      "Largest frame body a writer appends and a reader accepts; a longer claimed length is a bad frame and is never read. A notice is about 200 bytes and a header about 300, so the default leaves room for added fields. Twice this plus the frame prefix must fit journal.segmentMaxBytes.",
  }),
  tailReopenAttempts: count({
    default: 3,
    minimum: 1,
    maximum: 20,
    description:
      "Passes a reader waits on an incomplete or invalid tail before it declares a gap (a dead writer or a stalled copy, not a write in progress). The tail counts as the same while its offset and the file size are unchanged.",
  }),
  noticeGraceMs: ms({
    default: 5000,
    minimum: 500,
    maximum: 300000,
    description:
      "Provisional (design #245, section 12.9). How long after a record's rename shadow mode waits for its notice before counting the change as unannounced. In journal mode, how long after a reconcile scan finds a change the owner waits for a notice that explains it before asking the presence registry whether a failing or dead writer excuses it; a change still unexplained then waits for the writer's reported drops (see journal.registryRefreshMs) before it counts as unannounced and raises the older-version alert. Lowered to half of journal.reconcileMs if higher, since raising the interval to fit a grace would loosen the staleness bound.",
  }),
  quietWindowMs: ms({
    default: 7200000,
    minimum: 60000,
    maximum: 172800000,
    description:
      "In journal mode, how long without an unannounced change (a mailbox change the reconcile scan found that no notice explained: an older build writing to the data root) before the owner's alert about it can be raised again; each such change restarts the window. Raised to twice mailbox.gcIntervalMs if lower, so a steady older build's retention sweep runs at least once inside the window and does not re-raise the alert.",
  }),
  registryRefreshMs: ms({
    default: 30000,
    minimum: 1000,
    maximum: 600000,
    description:
      "How often a live journal writer refreshes its presence record, which carries its count of dropped notices. The default equals health.staleScanMs so a refresh can ride the same timer. In journal mode an owner waits twice this plus mailbox.watchFallbackPollMs after a reconcile scan (the writer's next refresh, the owner's next registry read and the poll that reads it) before it counts a change no notice explained as unannounced, so a writer's report of the notices it dropped excuses the change instead.",
  }),
  registryStaleMs: ms({
    default: 90000,
    minimum: 2000,
    maximum: 1800000,
    description:
      "Age at which a presence record counts as absent: a writer that missed this long is treated as gone, and a series with such a record may be removed. Raised to twice journal.registryRefreshMs if lower, so one missed refresh never looks like absence. Also raised to twice journal.noticeGraceMs plus the backstop poll's interval (the larger of mailbox.watchFallbackPollMs and mailbox.watchFallbackPollMaxMs) if lower, so a writer's report of dropped notices is still fresh when shadow mode settles the miss it explains. In journal mode a failing writer, or one of this host proven dead by its series lock, excuses a change the reconcile scan found when its record was fresh by this age at the start of the interval the change was made in.",
  }),
  wakeMinIntervalMs: ms({
    default: 100,
    minimum: 0,
    maximum: 1000,
    description:
      "Least time from one journal follower poll to the next that a file-system watch event starts early. An owner reading the journal watches its directories on this host and polls as soon as one changes, rather than at its next mailbox.watchFallbackPollMs poll, which stays the only detector for writes from another host of a network mount; a burst of changes within this window costs one poll. 0 polls on every burst at once.",
  }),
  statsRetentionMs: ms({
    default: 604800000,
    minimum: 3600000,
    maximum: 2592000000,
    description:
      "How long shadow mode keeps another owner's counters file under journal/stats on this host after its last rewrite; each owner in shadow mode removes this host's older ones once, after its first stats write attempt. Files of other hosts are never removed. The minimum is six times the largest journal.registryRefreshMs, the cadence at which a live owner rewrites its file, so a live owner's file is never old enough.",
  }),
});
