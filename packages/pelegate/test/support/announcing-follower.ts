// The stand-in for the process's journal follower in service tests (#320): every service world's
// store announces each durable write to one, as a store does in production, and each poll hands its
// subscribers one batch naming the mailboxes announced since the last poll, with the notice kinds
// the real follower reports; the first poll is the baseline and delivers nothing. A write made
// behind the store's back (a file written or removed by hand) is announced by nothing, as in
// production: only the reconcile scan finds it. The real follower over a real journal is covered by
// test/journal-owner-delivery.test.ts.

import { basename } from "node:path";
import type {
  ChangedMailbox,
  JournalBatch,
  JournalFollower,
  JournalSubscriber,
} from "../../src/ports/journal-follower.ts";
import type { MailboxChange, MailboxChangeSink } from "../../src/ports/store.ts";

/** A follower whose notices are the store's own announcements, delivered at the next poll. */
export class AnnouncingFollower implements JournalFollower {
  #subscribers: JournalSubscriber[] = [];
  #pending: MailboxChange[] = [];
  #baselined = false;
  /** Open `wakeOnChange` holds. */
  holds = 0;
  /** While set, the store's announcements are lost (a test that names changes itself). */
  muted = false;
  /** The store's change sink: every announced write waits for the next poll. */
  readonly sink: MailboxChangeSink = {
    announce: (change) => {
      if (!this.muted) this.#pending.push(change);
    },
  };

  subscribe(subscriber: JournalSubscriber): () => void {
    this.#subscribers.push(subscriber);
    return () => {
      this.#subscribers = this.#subscribers.filter((s) => s !== subscriber);
    };
  }

  poll(): void {
    this.#deliver(this.#take());
  }

  /** Hands every subscriber, now, a batch naming these mailboxes (one `state` notice each). */
  deliver(mailboxes: readonly string[]): void {
    this.#deliver(mailboxes.map((mailbox) => ({ kind: "state", mailbox })));
  }

  #take(): MailboxChange[] {
    // The first poll is the baseline (section 7.1): it records where the journal ends, so what was
    // announced before it is never delivered; the subscriber's own first walk finds it. The journal
    // is a fresh one (no series to resume), so the scheduler asks for no baseline scan.
    if (!this.#baselined) {
      this.#baselined = true;
      this.#pending.length = 0;
    }
    return this.#pending.splice(0);
  }

  #deliver(changes: readonly MailboxChange[]): void {
    const changed = new Map<string, { kinds: string[] }>();
    for (const change of changes) {
      const name = basename(change.mailbox);
      const entry = changed.get(name) ?? { kinds: [] };
      entry.kinds.push(
        change.recordKind === undefined ? change.kind : `${change.kind}:${change.recordKind}`,
      );
      changed.set(name, entry);
    }
    const batch: JournalBatch = {
      at: 0,
      active: true,
      complete: true,
      changed: [...changed].map(([mailbox, { kinds }]): ChangedMailbox => ({
        mailbox,
        notices: kinds.length,
        kinds,
        gapsUs: [],
      })),
      reconcile: [],
      series: { found: 0, created: 0, tornCompleted: 0 },
    };
    for (const subscriber of this.#subscribers) subscriber(batch);
  }

  wakeOnChange(): () => void {
    this.holds += 1;
    return () => void (this.holds -= 1);
  }

  close(): void {}

  /** Subscribers now listening. */
  get subscribed(): number {
    return this.#subscribers.length;
  }
}
