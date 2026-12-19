// The notice: what a journal frame body says when a store write happened (design
// docs/design-mailbox-journal.md section 5.1). Pure: it names what changed and nothing more, never
// message text or state (records stay the only transport, red line 3). The writer in
// store/journal-notifier.ts encodes, readers parse; an unknown kind means "re-read this mailbox".
import { createHash } from "node:crypto";

export type NoticeKind =
  | "created"
  | "state"
  | "record"
  | "processed"
  | "deleted"
  | "removed"
  | "reset";

const KINDS: ReadonlySet<string> = new Set<NoticeKind>([
  "created",
  "state",
  "record",
  "processed",
  "deleted",
  "removed",
  "reset",
]);

export interface Notice {
  kind: NoticeKind;
  /** The 32-hex mailbox directory name. */
  mailbox: string;
  /** The kind directory of a record notice. */
  recordKind?: string;
  seq?: number;
  /** A short digest of the scope id (`scopeDigest`), so a follower can skip foreign notices unread. */
  scope?: string;
  /** Writer wall-clock milliseconds; diagnostic only, ordering comes from position in the file. */
  at: number;
  /**
   * Microseconds from the durable step to the append. A diagnostic: the follower passes it on in
   * `ChangedMailbox.gapsUs`, and no consumer reads it since the shadow comparison's gap histogram
   * was removed (#320). TODO(#338): decide whether the follower still collects it; the field stays
   * in the format.
   */
  gapUs?: number;
}

/** What a reader makes of a body it cannot trust: re-read `mailbox` when there is one, else rescan. */
export type ParsedNotice = Notice | { kind: "unknown"; mailbox?: string };

const MAILBOX_NAME = /^[0-9a-f]{32}$/; // pelegate-protocol: a mailbox directory name, 32 lowercase hex (store/paths.ts)
const SCOPE_DIGEST_CHARS = 8; // pelegate-protocol: hex characters of a scope digest; long enough to skip foreign notices, short enough to keep a notice near 100 bytes. Followers skip notices by it (#343), so changing its length or algorithm is a journal format change

/** The short digest of a scope id that notices carry. Collisions only cost a foreign notice read. */
export function scopeDigest(scopeId: string): string {
  return createHash("sha256").update(scopeId).digest("hex").slice(0, SCOPE_DIGEST_CHARS);
}

/** The body of a notice; absent optional fields are left out. */
export function encodeNotice(n: Notice): Record<string, unknown> {
  return {
    kind: n.kind,
    mailbox: n.mailbox,
    ...(n.recordKind === undefined ? {} : { recordKind: n.recordKind }),
    ...(n.seq === undefined ? {} : { seq: n.seq }),
    ...(n.scope === undefined ? {} : { scope: n.scope }),
    at: n.at,
    ...(n.gapUs === undefined ? {} : { gapUs: n.gapUs }),
  };
}

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/**
 * Validates a frame body. Unknown fields are ignored (a later minor adds some). Anything that is
 * not a well-formed notice of a known kind comes back as `unknown`, carrying the mailbox when that
 * is itself valid, so the reader's answer is always "re-read" and never a guess.
 */
export function parseNotice(body: Record<string, unknown>): ParsedNotice {
  const mailbox =
    typeof body.mailbox === "string" && MAILBOX_NAME.test(body.mailbox) ? body.mailbox : undefined;
  const unknown = (): ParsedNotice => ({ kind: "unknown", ...(mailbox ? { mailbox } : {}) });
  if (!mailbox || typeof body.kind !== "string" || !KINDS.has(body.kind)) return unknown();
  const { recordKind, seq, scope, at, gapUs } = body;
  if (typeof at !== "number" || !Number.isFinite(at)) return unknown();
  if (recordKind !== undefined && typeof recordKind !== "string") return unknown();
  if (seq !== undefined && !isCount(seq)) return unknown();
  if (scope !== undefined && typeof scope !== "string") return unknown();
  if (gapUs !== undefined && !(typeof gapUs === "number" && Number.isFinite(gapUs) && gapUs >= 0))
    return unknown();
  return {
    kind: body.kind as NoticeKind,
    mailbox,
    ...(recordKind === undefined ? {} : { recordKind }),
    ...(seq === undefined ? {} : { seq }),
    ...(scope === undefined ? {} : { scope }),
    at,
    ...(gapUs === undefined ? {} : { gapUs }),
  };
}
