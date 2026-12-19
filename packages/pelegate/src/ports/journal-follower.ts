// The process's journal follower (docs/design-mailbox-journal.md sections 5.4 and 13, slice 6b): the
// one reader of the change journal in a process. It discovers series, keeps a cursor per series in
// memory, reads new notices, coalesces them by mailbox within a poll and hands every subscriber the
// same batch. Subscribers decide what a batch means; the follower acts on nothing. On request it
// watches the journal's directories on this host and polls early on a change (#310). Types only.

/** One mailbox that one or more notices named in a poll. */
export interface ChangedMailbox {
  /** The 32-hex mailbox directory name. */
  readonly mailbox: string;
  /** Notices read for it in this poll, at least 1; a notice is a hint, so the count only feeds diagnostics. */
  readonly notices: number;
  /**
   * What each notice named, in read order, one per notice: its kind, followed by `:<recordKind>`
   * for a `record` or `deleted` notice that carries one, or `unknown` for a notice the reader could
   * not trust or of a kind it does not know (which means "re-read the mailbox").
   */
  readonly kinds: readonly string[];
  /** The rename-to-notice gaps, in microseconds, that its well-formed notices carried, in read order. */
  readonly gapsUs: readonly number[];
  /**
   * The distinct scope digests its well-formed notices carried (`JournalFollower.scopeDigest`), in
   * first-seen order (#343). A consumer of one scope skips a mailbox whose notices all name another
   * scope's digest; `services/shared/journal-scope.ts` is that test.
   */
  readonly scopes: readonly string[];
  /**
   * True when at least one of its notices carried no scope digest: the writer did not know the
   * scope, or the reader could not trust the notice (`unknown`). Such a mailbox may be any
   * scope's, so every consumer reads it.
   */
  readonly unscoped: boolean;
}

/**
 * A reason to run the reconcile scan (section 5.6): something the journal may not have announced.
 * `series` is `<host>/<series>`.
 */
export type ReconcileReason =
  /**
   * A series reported a gap (corrupt bytes, a torn tail given up on, a missing segment, a bad
   * header, an io error); `reason` is the reader's gap reason. A series that cannot be read is an
   * `io` gap once when the failure starts, not on every poll while it lasts (#309). A resume at a
   * recorded end that skips notices is a gap too: a set-aside series whose files changed (with
   * the reason that set it aside), or a series whose lookup of its end had failed (`io`).
   */
  | {
      readonly kind: "gap";
      readonly series: string;
      readonly reason: string;
      readonly segment: number;
      readonly offset: number;
    }
  /** The journal's epoch changed under the follower: every cursor was dropped and the new epoch is read from byte 0. */
  | { readonly kind: "epoch"; readonly previous: string; readonly epoch: string }
  /** A series' directory disappeared while it was followed; what it held and was not yet read is lost. */
  | { readonly kind: "vanished"; readonly series: string }
  /** A live writer's registry record reports more dropped notices than before, or a failing state. */
  | { readonly kind: "drops"; readonly series: string }
  /** A frame whose body names no valid mailbox: something changed and the journal cannot say what. */
  | { readonly kind: "unreadable-notice"; readonly series: string };

/** What one poll read. Every subscriber receives the same batch; it must not be modified. */
export interface JournalBatch {
  /** The follower's clock when the poll began. */
  readonly at: number;
  /**
   * False when the journal is not followed: the marker is absent, unreadable, not ready or of
   * another major. Nothing was read and every cursor was dropped.
   */
  readonly active: boolean;
  /**
   * False when the poll failed part-way: what it had read is delivered (the cursors already moved
   * past it), the rest waits for the next poll. A series that could not be read does not make a
   * poll incomplete: the other series were read, and a `gap` reason names it.
   */
  readonly complete: boolean;
  /** Mailboxes notices named, each once, with what its notices said. */
  readonly changed: readonly ChangedMailbox[];
  readonly reconcile: readonly ReconcileReason[];
  /**
   * Series bookkeeping of this poll. `found - created` is the number of series this poll resumed
   * at their recorded end (the baseline of section 7.1: what they held before it is never
   * delivered); the reconcile scheduler (services/journal-reconcile.ts) depends on that to run a
   * scan after the baseline. The rest is for diagnostics.
   */
  readonly series: {
    /** Series followed for the first time, those found at the baseline included. */
    readonly found: number;
    /**
     * Of those, series read from byte 0: first seen after the baseline, or found at it but whose
     * recorded end could not be read (#309).
     */
    readonly created: number;
    /** Torn tails that completed on this poll, so were not a gap. */
    readonly tornCompleted: number;
  };
}

/** Receives every batch read after it subscribed. It may throw; that affects no other subscriber. */
export type JournalSubscriber = (batch: JournalBatch) => void;

export interface JournalFollower {
  /** Adds a subscriber; returns its unsubscribe. */
  subscribe(subscriber: JournalSubscriber): () => void;
  /**
   * Reads new notices now and delivers one batch to every subscriber. Unthrottled: the callers
   * decide the cadence. A call from inside a delivery does nothing. Never throws.
   */
  poll(): void;
  /**
   * Asks for early polls (#310, design section 5.4): while at least one hold is open, the follower
   * keeps a same-host file-system watch on the journal's directories, and a change there runs a
   * poll soon after (at most one per `journal.wakeMinIntervalMs`), delivered to every subscriber
   * like any other. It is only an optimization: the caller still polls on its own timer, which is
   * the only detector for writes from another host and whenever the watch is unavailable. Returns
   * the release; releasing every hold closes the watches. Never throws.
   */
  wakeOnChange(): () => void;
  /**
   * The digest notices carry for this scope id (`ChangedMailbox.scopes`). Pure and deterministic,
   * so a consumer computes its own once. Two scopes may share a digest, which only costs a read of
   * a foreign mailbox.
   */
  scopeDigest(scopeId: string): string;
  /** Drops every cursor, subscriber and watch; later calls do nothing. Never throws. */
  close(): void;
}
