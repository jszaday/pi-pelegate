// The parsed records of one unfinished agent's mailbox, kept between status reloads so a reload
// reads only the records written since the last one (#210).
//
// Invalidation rule. A record is immutable once written, and a record name (kind, sequence number,
// id) never denotes two different records within one incarnation of a mailbox: the sequence
// counter of a kind directory is durable and never reused. So an entry stays valid for as long as
// its name is listed. Every read lists the names (`recordNames`: a directory listing, no file is
// opened), drops each cached entry whose name is gone (a rolled-back request, a reset, a
// quarantined file) and reads only the names not cached yet, each through the `read` the
// listing handed back (the store's own validation, with no second listing). A mailbox removed and recreated restarts its counters at 1, so the cache belongs to one
// (mailbox, runId) pair and is emptied when either changes. Nothing else in the view is cached
// here: processed marks and state are read fresh by the caller on every reload.

import type { KindName, StoredRecord } from "../ports/records.ts";
import type { MailboxId, MailboxStore } from "../ports/store.ts";

export class MailboxRecordCache {
  #mailbox: MailboxId | undefined;
  #runId: string | undefined;
  readonly #records = new Map<string, StoredRecord<KindName>>();

  /** The records of `kinds` as `store.list` would return them now, reading only unseen names. */
  read<K extends KindName>(
    store: Pick<MailboxStore, "recordNames">,
    mailbox: MailboxId,
    runId: string,
    kinds: readonly K[],
  ): StoredRecord<K>[] {
    if (this.#mailbox !== mailbox || this.#runId !== runId) {
      this.#records.clear();
      this.#mailbox = mailbox;
      this.#runId = runId;
    }
    const names = store.recordNames(mailbox, kinds);
    const listed = new Set(names.map((n) => keyOf(n.kind, n.seq, n.id)));
    for (const key of this.#records.keys()) if (!listed.has(key)) this.#records.delete(key);
    for (const name of names) {
      const key = keyOf(name.kind, name.seq, name.id);
      if (this.#records.has(key)) continue;
      const stored = name.read();
      if (stored !== undefined) this.#records.set(key, stored);
    }
    return names.flatMap(({ kind, seq, id }) => {
      const stored = this.#records.get(keyOf(kind, seq, id));
      return stored !== undefined ? [stored as StoredRecord<K>] : [];
    });
  }
}

const keyOf = (kind: string, seq: number, id: string): string => `${kind}:${seq}:${id}`;
