import { bytes, count, ms, section } from "../fields.ts";

// Defaults, bounds and the cross-field rules are decided in docs/design-mailbox-journal.md
// sections 10 and 12.8; the rules are CONSTRAINTS in ../schema.ts. `journal.mode` arrives with the
// slice that reads it (shadow mode, #254): a mode with no reader would only freeze a name.
export const journalSection = section({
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
      "Provisional (design #245, section 12.9). How long after a record's rename shadow mode waits for its notice before counting the change as unannounced. Lowered to half of journal.reconcileMs if higher, since raising the interval to fit a grace would loosen the staleness bound.",
  }),
  quietWindowMs: ms({
    default: 7200000,
    minimum: 60000,
    maximum: 172800000,
    description:
      "How long without an unannounced change before a reader leaves mixed mode (an older build writes mailboxes without notices). Raised to twice mailbox.gcIntervalMs if lower, so an older build's retention sweep runs at least once inside the window.",
  }),
  registryRefreshMs: ms({
    default: 30000,
    minimum: 1000,
    maximum: 600000,
    description:
      "How often a live journal writer refreshes its presence record. The default equals health.staleScanMs so a refresh can ride the same timer.",
  }),
  registryStaleMs: ms({
    default: 90000,
    minimum: 2000,
    maximum: 1800000,
    description:
      "Age at which a presence record counts as absent: a writer that missed this long is treated as gone, and a series with such a record may be removed. Raised to twice journal.registryRefreshMs if lower, so one missed refresh never looks like absence.",
  }),
});
