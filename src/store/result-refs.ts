// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: semantic result refs `result:<label>#<n>` now name a record's sequence number in the mailbox's to-owner direction instead of a reservation file.
//
// The lookup that turns a ref into the stored result record. Nothing is
// written: the `<n>` is the result record's sequence number, so refs are stable and need no
// separate counter (see kinds/result.ts).

import { parseResultRef } from "../kinds/result-ref.ts";
import type { StoredRecord } from "../ports/records.ts";
import type { MailboxStore } from "../ports/store.ts";

/** The scope-qualified form stored in `ResultBinding.canonicalRef`: `<scopeId>/<label>#<n>`. */
export function canonicalResultRef(scopeId: string, label: string, seq: number): string {
  return `${scopeId}/${label}#${seq}`;
}

/** Finds the result record a `result:<label>#<n>` ref names within `scopeId`, if it exists. */
export function resolveResultRef(
  mailboxes: MailboxStore,
  scopeId: string,
  ref: string,
): StoredRecord<"result"> | undefined {
  const parsed = parseResultRef(ref);
  if (!parsed) return undefined;
  const mailbox = mailboxes.locate(scopeId, parsed.label);
  return mailboxes
    .list(mailbox, ["result"], { afterSeq: parsed.index - 1 })
    .find((stored) => stored.seq === parsed.index);
}
