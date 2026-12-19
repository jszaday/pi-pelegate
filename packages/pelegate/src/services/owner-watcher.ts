// The owner-side watcher: delivers child-to-owner records (ask, ownerMessage, result and any other
// kind whose delivery policy names the owner and `notify` injection) through the Notifier.
//
// Decisions:
// - Delivery is at-least-once with dedupe by record id (amendments A9, R4). A record is marked
//   processed (side "owner") only on the notifier's delivery receipt (`deliver(notice, onDelivered)`),
//   i.e. once the message is in the owner's session, not when `deliver` returns: a notice held for
//   a dialog or a coalescing window, or queued in pi's memory for a running turn, is not yet. A
//   crash, or a notifier that is shut down while holding it, leaves the record unprocessed and it
//   is delivered again after a restart.
//   A notifier passed here must call the receipt or the failure callback, or its records are never
//   marked. A throw from `deliver`, or a failure the notifier reports afterwards (`onFailed`: pi
//   accepted the call and later rejected the message), leaves the record unprocessed, holds every
//   later record of that mailbox (sequence order is kept), and retries on the next mailbox change
//   or after `mailbox.deliveryRetryMs`, up to `mailbox.deliveryMaxAttempts` timed retries; then the
//   owner is alerted and only a change or a restart retries again. Both failure paths share one
//   attempt count per record, which a receipt clears. A reported failure keeps the record's queue
//   entry, marked failed (not counted processed), and rewinds the cursor to just before it, so the
//   next pass delivers it again in its place; later records already received wait behind it.
// - The cursor (highest sequence number fully handled per mailbox) is in memory only. After a
//   restart the whole mailbox is listed again and the persisted processed ids drop what was
//   delivered, so records written while the owner was down are delivered once (FM-02).
// - Only this owner session's mailboxes are watched (R13); a mailbox created later is picked up by
//   the store's `watchAll`. Per-mailbox watchers are attached before the first read, so a record
//   written in between is never missed.
// - An `ask` that was answered, or whose request already has a result, is not delivered: the
//   child no longer waits for it. It is marked processed so it is not looked at again. The absence
//   of `pendingAskId` in the state is deliberately not used: a child may write the record before
//   its state.
// - A record the store cannot read (corrupt JSON, schema mismatch, over its size limit) is moved
//   by `list` into `<mailbox>/rejected/` (`onInvalid`), so it never holds back the later records of
//   its mailbox, and it is never marked processed. Each quarantined record is reported to the owner
//   exactly once, after the listing, with one alert and one attention notice naming the agent, the
//   record kind and file, the cause, where the file now is, and the action. The report is best
//   effort: the file has moved, so a later pass cannot see it again, and a crash between the move
//   and the report leaves it unreported, but still in `rejected/` where it can be inspected; a
//   persisted pending-report list was judged not worth its cost for a record that is already
//   isolated. A listing that throws for another reason (an unreadable directory, a failed
//   rename) still makes the loop survive, with one alert and one attention notice per distinct
//   problem (FM-07), and the mailbox resumes when the problem is fixed.
// - Marks land in sequence order per mailbox: each delivered record joins that mailbox's queue and
//   only the head of the queue is marked once it has its receipt, so a later receipt waits for the
//   earlier ones. Retention (`#hasUnprocessedResult` in the store) relies on this: it assumes a
//   later record is never marked while an earlier result is not. A stale ask joins the queue
//   already received. Records in the queue count as processed for the delivery plan, so a record
//   whose receipt is pending is not delivered twice in this process. A receipt that arrives after
//   `stop` (the shutdown flush of the coalescer) still marks.
// - A fenced child (its owner is stopping it, shared/reap.ts) delivers nothing; see #drainMailbox.
//   A cancelled stop lifts the fence in-process; the held records go out at the next pass: on the
//   scan path the own state write wakes `watchAll`, on the journal path the notice naming this
//   process's own mailbox, while a pass has held something, re-checks the fence and walks (#335).
// - Two pi processes may run on one owner session id. Deliver plus mark is done under
//   `claimDelivery(mailbox)` (a cross-process lock supplied by the root) with the processed set read
//   after the lock is taken, so the second process sees the first's mark and skips the record. The
//   mark can now come after the pass ends, so the lock is kept while the mailbox's queue is not
//   empty (reused by later passes) and released when its last mark lands, or at `stop`. A crash
//   between deliver and mark still repeats the record (at-least-once). When the lock is held
//   elsewhere the pass is retried after `mailbox.deliveryRetryMs`.
// - A saved mark calls `onMarked` with its mailbox (once per flush), so the status view re-reads at once instead of
//   waiting for a file-system notification or the periodic scan (#141). It is not called for a
//   failed save: the result stays unsettled until the retried save is durable. It needs no wake of
//   a parked mailbox: a mailbox is parked only with an empty queue, so a mark in flight means it
//   is not parked.
// - The journal path (`OwnerWatcherDeps.journal`, docs/design-mailbox-journal.md sections 5.4 and
//   5.6, #279): the watcher learns of changes from the process's journal follower and drains only
//   the mailboxes each batch names, and every reconcile scan is a full walk through the same #sync
//   and #drain as the scan path. It sets up neither `watchAll` nor a per-mailbox `watch`: their
//   backstop polls list every mailbox per tick, which is the cost the journal removes, and the
//   reconcile scan is the backstop instead (a lost notice, or a writer that announces nothing, is
//   found within `journal.reconcileMs`). Nothing parks, since an idle mailbox costs nothing here.
//   The follower is polled `mailbox.watchFallbackPollMs` after the last batch any subscriber caused,
//   the bound a missed file-system event has on the scan path. A notice for a mailbox that is gone,
//   not yet written, unreadable or another owner's is a no-op; the reconcile scan finds removals.
//   There is no walk change to compare, so a shadow is refused with it (OwnerWatcherDeps).

import { correlate } from "../core/correlation.ts";
import { inSequence, kindIndex, planDelivery } from "../core/delivery.ts";
import { KINDS } from "../kinds/registry.ts";
import type { AnyKindDef } from "../kinds/contract.ts";
import type { JournalBatch, JournalFollower } from "../ports/journal-follower.ts";
import type { ReconcileScan, ReconcileScheduler } from "../ports/journal-reconcile.ts";
import type { JournalShadow } from "../ports/journal-shadow.ts";
import type { AnyRecord, KindName, StoredRecord } from "../ports/records.ts";
import type { Notifier, OwnerNotice, TimerHandle, Unsubscribe } from "../ports/runtime.ts";
import type { Lifecycle } from "../ports/services.ts";
import type {
  ContentChange,
  MailboxEntry,
  MailboxId,
  MailboxStore,
  RejectedRecord,
} from "../ports/store.ts";
import type { CommonDeps } from "./shared/deps.ts";
import { LifecycleGuard } from "./shared/lifecycle-guard.ts";
import { listOwnedAgents } from "./shared/owned-agents.ts";
import { isFenced } from "./shared/stop-fence.ts";
import { formatOwnerRecord } from "./messaging-format.ts";

interface OwnerWatcherScanDeps extends CommonDeps {
  store: MailboxStore;
  notifier: Notifier;
  /** Kind registry; default: the shipped KINDS. */
  kinds?: readonly AnyKindDef[];
  /**
   * Takes the cross-process delivery lock of one mailbox and returns its release, or undefined
   * when another process holds it. Absent: deliveries are not serialized across processes.
   */
  claimDelivery?: (mailbox: MailboxId) => (() => void) | undefined;
  /**
   * Called after a processed mark was saved. The owner's status view hears the mark through the
   * store's watch only, which can be late or absent; the root passes its refresh so a row waiting
   * on this mark settles at once. It names the mailbox whose marks were saved, so the view re-reads
   * that agent only (#211, #281).
   */
  onMarked?: (mailbox: MailboxId) => void;
  /**
   * The journal shadow reader (docs/design-mailbox-journal.md, slice 6). The watcher tells it which
   * mailboxes its own walk found changed and lets it poll the journal; nothing here reads a notice
   * back, so discovery is the same with or without it. The watcher owns it: stop() closes it.
   * Absent: exactly the behaviour without a journal.
   */
  shadow?: JournalShadow;
  journal?: never;
}

/**
 * The scan path (`shadow` optional) or the journal path (`journal`), never both: the journal path
 * makes no walk changes, so a shadow given with it would poll and write counters of notices alone,
 * which would read as disagreement in the cutover review.
 */
export type OwnerWatcherDeps =
  | OwnerWatcherScanDeps
  | (Omit<OwnerWatcherScanDeps, "shadow" | "journal"> & {
      shadow?: never;
      /**
       * The journal path (see the header): present, the watcher drains what the journal's notices
       * name and walks at every reconcile scan, and it watches no mailbox. The root owns both; the
       * watcher only subscribes, and must subscribe before the scheduler starts (the watcher's own
       * start walks once anyway).
       */
      journal: OwnerWatcherJournal;
    });

/** What the journal path takes from the composition root. */
export interface OwnerWatcherJournal {
  /**
   * The process's journal follower; the watcher polls it and drains what each batch names. It holds
   * `wakeOnChange` while it owns an unsettled child, so a write on this host is read before its
   * next poll (#310).
   */
  follower: Pick<JournalFollower, "subscribe" | "poll" | "wakeOnChange">;
  /** The reconcile scan scheduler; each scan's entries are walked like the scan path's own listing. */
  reconcile: Pick<ReconcileScheduler, "subscribe">;
}

/**
 * Notice kinds after which a mailbox once found to be another owner's is read again: only a
 * record, a mark or a deletion cannot change whose it is. `unknown` and any new kind read again.
 */
const OWNERLESS_KINDS: ReadonlySet<string> = new Set(["record", "processed", "deleted"]);
const mayChangeOwner = (kind: string): boolean => !OWNERLESS_KINDS.has(kind.split(":")[0]!);

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A delivered record; `received` once the notifier gave its receipt. */
interface Pending {
  id: string;
  seq: number;
  received: boolean;
  /** The notifier reported a failure after accepting the call; the record is delivered again. */
  failed: boolean;
}

/** One started run of the watcher; a restart builds a new one, so stale callbacks stay dead. */
class Run {
  readonly guard: LifecycleGuard;
  readonly subscriptions = new Map<MailboxId, Unsubscribe>();
  /**
   * Highest sequence number fully handled per mailbox. Listing after it is safe only because the
   * store allocates a sequence number and publishes that record's file under one lock
   * (FileMailboxStore.append, #withSequenceLock), so a record with a lower number is always
   * visible before a higher one; if that changes, list from 0 and rely on the processed ids.
   */
  readonly cursor = new Map<MailboxId, number>();
  /** Run id of the state each cursor belongs to; a different run restarts the sequence at 1. */
  readonly runIds = new Map<MailboxId, string>();
  readonly labels = new Map<MailboxId, string>();
  /** Failed delivery attempts per record id. */
  readonly attempts = new Map<string, number>();
  /** Per mailbox, delivered records in sequence order that are not marked processed yet. */
  readonly queues = new Map<MailboxId, Pending[]>();
  /** Delivery locks held across passes, released when a mailbox's queue empties or at stop. */
  readonly claims = new Map<MailboxId, () => void>();
  /** Mailboxes in the middle of a pass: their lock is released at the end of it, not before. */
  readonly passing = new Set<MailboxId>();
  /** Mailboxes with a mark flush in progress; a second flush for one waits behind it (one at a time). */
  readonly flushing = new Set<MailboxId>();
  /** Flushes in progress, so stop() leaves no saved-but-unfinished mark behind. */
  readonly flushes = new Set<Promise<void>>();
  /** Open problem per mailbox, so a repeated failure is reported once. */
  readonly problems = new Map<MailboxId, string>();
  /** Journal path: this owner's mailboxes, as the last walk or a notice found them. */
  readonly known = new Set<MailboxId>();
  /**
   * Journal path: mailboxes a notice named whose state is another owner's, so a later record or
   * mark notice for them costs no read. Cleared at every reconcile scan, which bounds it.
   */
  readonly foreign = new Set<MailboxId>();
  /** Journal path: the next follower poll, re-armed by every batch whoever polled. */
  poll?: TimerHandle;
  /** Journal path: the journal is not followed, and that was logged (once per inactive stretch). */
  inactive = false;
  /**
   * A pass found this process fenced and held a child's records (#drainMailbox). On the journal
   * path a notice naming this process's own mailbox then re-checks the fence, and walks once if it
   * lifted (#335); the next walk clears it.
   */
  heldByFence = false;
  /**
   * Journal path: own mailboxes whose last state read showed an unsettled lifecycle (not `settled`
   * or `exited`), the children that may still write without this owner acting first.
   */
  readonly unsettled = new Set<MailboxId>();
  /** Journal path: the release of the follower's `wakeOnChange` hold, while held (#310). */
  wake?: () => void;
  /**
   * Exited mailboxes with nothing left to deliver, by the content signature they were parked at.
   * They have no watch or poll of their own and are not drained until that signature changes.
   */
  readonly dormant = new Map<MailboxId, string>();
  retry?: TimerHandle;
  /** The first sync ran; a mailbox found after it is a change for the shadow comparison. */
  synced = false;
  /**
   * What the walk found changed since the shadow was last told, by mailbox (see
   * `OwnerWatcherDeps.shadow`): the classes of change its watch saw, or `other` for a mailbox found
   * after the first sync, whose change the walk cannot classify.
   */
  readonly changed = new Map<MailboxId, Set<ContentChange>>();
  note(mailbox: MailboxId, changes: readonly ContentChange[]): void {
    if (changes.length === 0) return;
    const seen = this.changed.get(mailbox);
    if (seen) for (const change of changes) seen.add(change);
    else this.changed.set(mailbox, new Set(changes));
  }
  constructor(guard: LifecycleGuard) {
    this.guard = guard;
  }
}

export class OwnerWatcher implements Lifecycle {
  readonly #deps: OwnerWatcherDeps;
  readonly #kinds: readonly AnyKindDef[];
  readonly #ownerKinds: KindName[];
  #run?: Run;
  /**
   * Problems reported so far; a pass that reported none is the one that may clear its entry. One
   * counter for all mailboxes is safe only because #drainMailbox and #deliverRecords contain no
   * awaits, so no other mailbox's pass can report in the middle of one. If a pass ever becomes
   * async, this must be a counter per mailbox.
   */
  #reports = 0;
  /** When the shadow was last polled from here (see #shadowNote). */
  #shadowPolledAt: number | undefined;

  constructor(deps: OwnerWatcherDeps) {
    // For callers the types do not reach (JavaScript, casts): see OwnerWatcherDeps.
    if (deps.journal && deps.shadow)
      throw new Error(
        "owner watcher: a journal shadow and the journal path were both given; pass the shadow only in shadow mode.",
      );
    this.#deps = deps;
    this.#kinds = deps.kinds ?? KINDS;
    this.#ownerKinds = this.#kinds
      .filter((def) => def.delivery.recipient === "owner" && def.delivery.injection === "notify")
      .map((def) => def.name);
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.#run || signal?.aborted) return;
    const { clock, logger, store } = this.#deps;
    const run = new Run(new LifecycleGuard("owner-watcher", clock, logger));
    this.#run = run;
    const journal = this.#deps.journal;
    if (journal) {
      run.guard.own(
        journal.follower.subscribe(
          run.guard.callback((batch: JournalBatch) => this.#hear(run, batch)),
        ),
      );
      run.guard.own(
        journal.reconcile.subscribe(
          run.guard.callback((scan: ReconcileScan) => this.#reconciled(run, scan)),
        ),
      );
      run.guard.own(() => this.#releaseWake(run));
    } else {
      // The shadow's baseline comes before the first walk, so notices of what the walk then changes are news.
      this.#shadowPolledAt = undefined;
      this.#shadowNote(run);
      run.guard.own(
        store.watchAll(
          run.guard.callback(() => this.#sync(run)),
          { scopeId: this.#deps.identity.scopeId, content: true },
        ),
      );
    }
    run.guard.own(() => {
      for (const unsubscribe of run.subscriptions.values()) unsubscribe();
      run.subscriptions.clear();
      // Marks that still arrive after stop run without the lock; see the header.
      for (const release of run.claims.values()) release();
      run.claims.clear();
    });
    // Journal path: the follower records the end of every series before the first walk (section
    // 7.1: record the ends, then scan, then tail), so whatever the walk misses is announced after it.
    if (journal) this.#pollJournal(run);
    try {
      this.#sync(run);
    } catch (error) {
      // The subscription stays; the next mailbox change retries.
      logger.error("owner watcher: first scan failed", { error: errorText(error) });
      this.#deps.notifier.alert(
        `pelegate could not read this session's agent mailboxes: ${errorText(error)} Fix the problem named above; ${this.#resumes()}`,
        "error",
      );
    }
  }

  async stop(): Promise<void> {
    const run = this.#run;
    this.#run = undefined;
    // Marks being saved finish before the delivery locks go, or a second process could deliver
    // the record again.
    if (run) await Promise.all(run.flushes);
    run?.guard.dispose();
    if (run) this.#closeShadow();
  }

  /**
   * Reconcile the per-mailbox watchers with the owned mailboxes, then drain each. `owned` is a
   * reconcile scan's listing of them (journal path); absent, the store is scanned here.
   */
  #sync(run: Run, owned?: readonly MailboxEntry[]): void {
    if (run.guard.disposed) return;
    const { store, identity } = this.#deps;
    const entries = owned ?? listOwnedAgents(store, identity).entries;
    const live = new Set(entries.map((entry) => entry.mailbox));
    if (this.#deps.journal) {
      this.#walkJournal(run, live);
      return;
    }
    // TODO(#320): the scan path below runs only in scan and shadow mode, the transition's escape
    // hatches; remove it with them.
    for (const [mailbox, unsubscribe] of run.subscriptions) {
      if (live.has(mailbox)) continue;
      unsubscribe();
      run.subscriptions.delete(mailbox);
      this.#forget(run, mailbox);
    }
    for (const mailbox of run.dormant.keys()) {
      if (live.has(mailbox)) continue;
      run.dormant.delete(mailbox);
      run.cursor.delete(mailbox);
      run.runIds.delete(mailbox);
      run.labels.delete(mailbox);
    }
    const parked = new Set([...live].filter((mailbox) => this.#stillDormant(run, mailbox)));
    const before = new Map(
      entries
        .filter((e) => e.state.lifecycle === "exited" && !parked.has(e.mailbox))
        .map((e) => [e.mailbox, this.#signatureOf(e.mailbox)]),
    );
    for (const mailbox of live) {
      if (run.subscriptions.has(mailbox) || parked.has(mailbox)) continue;
      if (run.synced) run.note(mailbox, ["other"]);
      run.subscriptions.set(
        mailbox,
        store.watch(
          mailbox,
          run.guard.callback((changes: () => readonly ContentChange[]) => {
            this.#drain(run, mailbox);
            // Only with a shadow: the scan path does no more work than without the journal.
            if (this.#deps.shadow) run.note(mailbox, changes());
            this.#shadowNote(run);
          }),
        ),
      );
    }
    for (const mailbox of live) if (!parked.has(mailbox)) this.#drain(run, mailbox);
    for (const [mailbox, signature] of before) this.#park(run, mailbox, signature);
    run.synced = true;
    this.#shadowNote(run);
  }

  /** When a pass that failed is tried again, for the owner's alert. */
  #resumes(): string {
    return this.#deps.journal
      ? "delivery resumes at the next reconcile scan, within journal.reconcileMs, or sooner for an agent whose mailbox changes."
      : "delivery resumes on the next mailbox change.";
  }

  /** Drops what the run holds for a mailbox that is no longer this owner's or no longer exists. */
  #forget(run: Run, mailbox: MailboxId): void {
    run.cursor.delete(mailbox);
    run.runIds.delete(mailbox);
    run.labels.delete(mailbox);
    run.problems.delete(mailbox);
    run.queues.delete(mailbox);
    run.claims.get(mailbox)?.();
    run.claims.delete(mailbox);
    run.unsettled.delete(mailbox);
  }

  /** Journal path: a full walk, the first one or a reconcile scan's. Watches nothing, parks nothing. */
  #walkJournal(run: Run, live: ReadonlySet<MailboxId>): void {
    // Every mailbox is drained below, so a fence that still holds sets this again.
    run.heldByFence = false;
    for (const mailbox of run.known) {
      if (live.has(mailbox)) continue;
      run.known.delete(mailbox);
      this.#forget(run, mailbox);
    }
    for (const mailbox of live) {
      run.known.add(mailbox);
      run.foreign.delete(mailbox);
    }
    for (const mailbox of live) this.#drain(run, mailbox);
    this.#holdWake(run);
  }

  /** Journal path: every reconcile scan walks the owned mailboxes it listed. */
  #reconciled(run: Run, scan: ReconcileScan): void {
    if (run.guard.disposed) return;
    run.foreign.clear();
    const { sessionId } = this.#deps.identity;
    this.#sync(
      run,
      scan.entries.filter((entry) => entry.state.ownerSessionId === sessionId),
    );
    this.#holdWake(run);
  }

  /** Journal path: one follower batch drains exactly the mailboxes its notices named. */
  #hear(run: Run, batch: JournalBatch): void {
    if (run.guard.disposed) return;
    this.#armPoll(run);
    if (!batch.active) {
      // Once per inactive stretch: an active batch ends it.
      if (!run.inactive)
        this.#deps.logger.warn(
          "owner watcher: the change journal is not being followed (its marker is missing, unreadable, not ready or of another major version); new records are delivered by the reconcile scan, within journal.reconcileMs, until it is.",
        );
      run.inactive = true;
      return;
    }
    run.inactive = false;
    const { store, identity } = this.#deps;
    let ownNamed = false;
    for (const changed of batch.changed) {
      const mailbox = store.mailboxNamed(changed.mailbox);
      if (mailbox === undefined) continue;
      if (mailbox === identity.child?.mailbox) ownNamed = true;
      if (!run.known.has(mailbox) && !this.#adopt(run, mailbox, changed.kinds)) continue;
      this.#drain(run, mailbox);
    }
    // A cancelled stop lifts our fence with a write to our own state, which names none of the
    // children whose records the fence held (#335): walk them all once, as the scan path's
    // watchAll does on any change. Only while something is held, and only once the fence is gone,
    // so an own-state write while fenced, or with nothing held, costs no walk.
    if (ownNamed && run.heldByFence && !isFenced(store, identity)) this.#sync(run);
    this.#holdWake(run);
  }

  /**
   * Journal path: whether a mailbox a notice named and no walk listed is this owner's (a child
   * started since the last walk). One fresh state read; a mailbox that is gone, has no state yet or
   * cannot be read is a no-op, and the reconcile scan settles it.
   */
  #adopt(run: Run, mailbox: MailboxId, kinds: readonly string[]): boolean {
    if (run.foreign.has(mailbox) && !kinds.some(mayChangeOwner)) return false;
    const { store, identity } = this.#deps;
    let state;
    try {
      state = store.readState(mailbox);
    } catch {
      return false;
    }
    if (state === undefined) return false;
    if (state.ownerSessionId !== identity.sessionId || state.scopeId !== identity.scopeId) {
      run.foreign.add(mailbox);
      return false;
    }
    run.foreign.delete(mailbox);
    run.known.add(mailbox);
    return true;
  }

  /** Journal path: polls the follower; its batch, from this poll or another's, re-arms the next. */
  #pollJournal(run: Run): void {
    if (run.guard.disposed) return;
    run.poll = undefined;
    const idle = run.unsettled.size === 0;
    try {
      this.#deps.journal?.follower.poll();
    } catch (error) {
      this.#deps.logger.warn("owner watcher: the journal follower's poll failed", {
        error: errorText(error),
      });
    }
    // No batch came back (a closed follower, or a poll nested in another's delivery): poll again later.
    if (!run.poll) this.#armPoll(run);
    // Only a timer poll that starts and ends with no unsettled child releases the hold: one whole
    // interval after the last child settled, so a child that flips between settled and running
    // does not open and close the watches on every notice.
    if (idle && run.unsettled.size === 0) this.#releaseWake(run);
  }

  /**
   * Journal path (#310): takes the follower's early-poll hold while this owner has an unsettled
   * child, the only time it waits for a write it did not cause. A leaf agent, or an owner whose
   * children have all settled, watches nothing: a write after that (a continuation's acceptance, a
   * late record) is read at the next timer poll, and an unsettled state found then takes the hold
   * again. The hold only makes reads earlier; nothing waits on it.
   */
  #holdWake(run: Run): void {
    if (run.guard.disposed || run.wake || run.unsettled.size === 0) return;
    const follower = this.#deps.journal?.follower;
    if (!follower) return;
    try {
      run.wake = follower.wakeOnChange();
    } catch (error) {
      this.#deps.logger.warn("owner watcher: the journal follower's wakeOnChange failed", {
        error: errorText(error),
      });
    }
  }

  #releaseWake(run: Run): void {
    const release = run.wake;
    run.wake = undefined;
    try {
      release?.();
    } catch {}
  }

  /**
   * The timer poll, `mailbox.watchFallbackPollMs` after the last batch. A same-host write is read
   * sooner, by the follower's early poll (`wakeOnChange`, #310), whose batch re-arms this timer;
   * the timer stays the only detector of another host's writes and of a failed watch.
   */
  #armPoll(run: Run): void {
    run.poll?.cancel();
    run.poll = run.guard.setTimeout(
      () => this.#pollJournal(run),
      this.#deps.settings.mailbox.watchFallbackPollMs,
    );
  }

  /**
   * Tells the shadow which mailboxes the walk found changed, then lets it read the journal. It runs
   * after the walk's own work and swallows every failure, so it cannot delay or alter discovery.
   */
  #shadowNote(run: Run): void {
    const shadow = this.#deps.shadow;
    if (!shadow || run.guard.disposed) return;
    // A mailbox id is the directory's path; the journal names it by its last component.
    const changed = [...run.changed].map(([mailbox, changes]) => ({
      mailbox: mailbox.split(/[\\/]/).pop() ?? mailbox,
      changes: [...changes],
    }));
    run.changed.clear();
    try {
      if (changed.length > 0) shadow.observe(changed);
      // Polled at most once per journal.noticeGraceMs: the shadow's own timer polls at that
      // interval too, so no notice waits longer than a grace window to be read, and a burst of
      // watch events costs one pass over the journal, not one each.
      const now = this.#deps.clock.now();
      const every = this.#deps.settings.journal.noticeGraceMs;
      if (this.#shadowPolledAt === undefined || now - this.#shadowPolledAt >= every) {
        this.#shadowPolledAt = now;
        shadow.poll();
      }
    } catch (error) {
      this.#shadowFailed("compare", error);
    }
  }

  #closeShadow(): void {
    try {
      this.#deps.shadow?.close();
    } catch (error) {
      this.#shadowFailed("close", error);
    }
  }

  #shadowFailed(what: string, error: unknown): void {
    try {
      this.#deps.logger.warn(
        `owner watcher: the journal shadow failed to ${what} (${errorText(error)}); discovery is unaffected. Set journal.mode to scan to turn the shadow off.`,
      );
    } catch {}
  }

  #signatureOf(mailbox: MailboxId): string | undefined {
    try {
      return this.#deps.store.contentSignature(mailbox);
    } catch {
      return undefined;
    }
  }

  /** Whether a parked mailbox is unchanged since it was parked; a changed one is released. */
  #stillDormant(run: Run, mailbox: MailboxId): boolean {
    const signature = run.dormant.get(mailbox);
    if (signature === undefined) return false;
    if (this.#signatureOf(mailbox) === signature) return true;
    run.dormant.delete(mailbox);
    return false;
  }

  /**
   * An exited agent whose records were all delivered and marked needs no watch of its own: the
   * shared `watchAll` sees any change to the mailbox, and a change wakes it again. It stays
   * watched while anything is undelivered, held, retried or being marked, while this owner is
   * fenced, and when the mailbox changed during the pass (the next wake parks it).
   */
  #park(run: Run, mailbox: MailboxId, before: string | undefined): void {
    const { store, identity } = this.#deps;
    if (before === undefined || !run.subscriptions.has(mailbox)) return;
    if ((run.queues.get(mailbox)?.length ?? 0) > 0 || run.problems.has(mailbox)) return;
    if (run.claims.has(mailbox) || run.passing.has(mailbox) || run.retry) return;
    if (isFenced(store, identity) || this.#signatureOf(mailbox) !== before) return;
    run.subscriptions.get(mailbox)?.();
    run.subscriptions.delete(mailbox);
    run.dormant.set(mailbox, before);
  }

  /**
   * One mailbox's pass. Its failures stay with it: an unreadable state or processed file, or a
   * formatting error, is reported once per problem and never skips the other mailboxes.
   */
  #drain(run: Run, mailbox: MailboxId): void {
    if (run.guard.disposed) return;
    try {
      this.#drainMailbox(run, mailbox);
    } catch (error) {
      this.#reportProblem(
        run,
        mailbox,
        run.labels.get(mailbox) ?? mailbox,
        `Reading or delivering this mailbox failed: ${errorText(error)} Fix or remove the file it names; ${this.#resumes()}`,
      );
    }
  }

  // TODO(#53): the quarantine report is best effort; a crash after the move into rejected/ leaves it unreported.
  #drainMailbox(run: Run, mailbox: MailboxId): void {
    const { store, identity } = this.#deps;
    // Our owner is stopping us and our subtree (the stop fence): hold our children's records, so
    // a "child exited" result cannot wake us into respawning it. A resume starts a fresh process
    // without the fence, and the held records are delivered then.
    if (isFenced(store, identity)) {
      run.heldByFence = true;
      return;
    }
    this.#retryMarks(run, mailbox);
    const state = store.readState(mailbox);
    // Not ours any more (state rewritten for another owner session): nothing to deliver.
    if (!state || state.ownerSessionId !== identity.sessionId) {
      run.unsettled.delete(mailbox);
      return;
    }
    if (state.lifecycle === "settled" || state.lifecycle === "exited")
      run.unsettled.delete(mailbox);
    else run.unsettled.add(mailbox);
    const label = state.label;
    run.labels.set(mailbox, label);
    // The mailbox was removed and recreated for a new run between two passes: its sequence numbers
    // start again at 1, so the old cursor would skip them.
    if (run.runIds.get(mailbox) !== state.runId) {
      if (run.runIds.has(mailbox)) {
        run.cursor.delete(mailbox);
        // Its queued ids belong to the old run's records, which are gone.
        run.queues.delete(mailbox);
      }
      run.runIds.set(mailbox, state.runId);
    }

    let records: StoredRecord[];
    const rejected: RejectedRecord[] = [];
    try {
      records = store.list(mailbox, this.#ownerKinds, {
        afterSeq: run.cursor.get(mailbox) ?? 0,
        onInvalid: (record) => rejected.push(record),
      });
    } catch (error) {
      this.#reportRejected(label, rejected);
      this.#reportProblem(run, mailbox, label, errorText(error));
      return;
    }
    this.#reportRejected(label, rejected);
    this.#dropVanished(run, mailbox, records);
    if (records.length === 0) {
      run.problems.delete(mailbox);
      return;
    }

    // Held across the processed read, the deliveries and their marks, so a second process on this
    // session id waits for our marks instead of delivering the same records.
    // A lock from an earlier pass still guards this mailbox while its marks are pending.
    let release: (() => void) | undefined = run.claims.get(mailbox);
    try {
      release ??= this.#deps.claimDelivery?.(mailbox);
    } catch (error) {
      // The claimer's message names the lock and the action; retry on the timer (one report per
      // distinct message, one timer pending) so a lone final record is not stranded.
      this.#reportProblem(
        run,
        mailbox,
        label,
        `${errorText(error)} Delivery is retried automatically.`,
      );
      this.#scheduleRetry(run);
      return;
    }
    if (this.#deps.claimDelivery && !release) {
      this.#scheduleRetry(run);
      return;
    }
    if (release) run.claims.set(mailbox, release);
    run.passing.add(mailbox);
    try {
      const reports = this.#reports;
      this.#deliverRecords(run, mailbox, label, records);
      // Cleared only by a pass that ran without reporting a problem, so a lock failure retried
      // on the timer, or a pass that fails the same way again, reports once.
      if (this.#reports === reports) run.problems.delete(mailbox);
    } finally {
      run.passing.delete(mailbox);
      this.#releaseIfIdle(run, mailbox);
    }
  }

  #deliverRecords(run: Run, mailbox: MailboxId, label: string, records: StoredRecord[]): void {
    const { store, settings } = this.#deps;
    const index = kindIndex(this.#kinds);
    // One read of the processed file for the pass, taken after the delivery lock.
    const processed = new Set(store.processedIds(mailbox, "owner"));
    for (const pending of run.queues.get(mailbox) ?? [])
      if (!pending.failed) processed.add(pending.id);
    const plan = planDelivery(
      records,
      "owner",
      index,
      { idle: true, completionPending: false },
      processed,
    );
    const requests = lazy(() => this.#requestThreads(mailbox));
    const replies = lazy(() => this.#replies(mailbox));
    const approvals = lazy(() => this.#approvalOutcomes(mailbox));
    const highest = inSequence(records, index).at(-1)!.seq;
    for (const { stored } of plan.deliver) {
      if (run.guard.disposed) return;
      const record = stored.record;
      const staleAsk = record.kind === "ask" && this.#askIsStale(record, records, replies());
      const staleApproval =
        record.kind === "approvalRequest" && this.#approvalIsStale(record, records, approvals());
      if (staleAsk || staleApproval) {
        // A late-failed delivery of this ask still holds its entry: reuse it, one entry per id.
        const held = run.queues.get(mailbox)?.find((p) => p.id === record.id);
        if (held) {
          held.received = true;
          held.failed = false;
        } else this.#enqueue(run, mailbox, record.id, stored.seq, true);
        this.#flush(run, mailbox);
        run.cursor.set(mailbox, stored.seq);
        continue;
      }
      const def = index.get(record.kind)!;
      const notice = formatOwnerRecord(stored, {
        label,
        resultMaxBytes: settings.mailbox.resultInjectMaxBytes,
        newBoundary: () => this.#deps.ids.uuid(),
        requestKnown: record.kind !== "result" || requestKnown(requests(), record.requestId),
        wake: def.delivery.wake,
        closeHoldMs: settings.delegation.closeOnResult
          ? settings.delegation.closeOnResultHoldMs
          : 0,
      });
      if (!notice) {
        // A kind with owner/notify delivery but no formatter: say so, never drop it silently.
        this.#reportProblem(
          run,
          mailbox,
          label,
          `The ${record.kind} record ${record.id} has no owner-notice format; add one to messaging-format.ts or change its kind's delivery policy.`,
        );
        return;
      }
      // A failed entry keeps its place in the queue, so its redelivery is marked in order.
      const retried = run.queues.get(mailbox)?.find((p) => p.id === record.id && p.failed);
      const pending = retried ?? this.#enqueue(run, mailbox, record.id, stored.seq, false);
      pending.failed = false;
      let settled = false;
      const failed = (error: unknown): void => {
        if (settled || run.guard.disposed) return;
        settled = true;
        this.#failDelivery(run, mailbox, pending, notice, error);
      };
      const accepted = this.#deliver(
        run,
        notice,
        record.id,
        () => {
          if (settled) return;
          settled = true;
          run.attempts.delete(record.id);
          pending.received = true;
          this.#flush(run, mailbox);
        },
        failed,
      );
      if (!accepted) {
        // Rejected: not delivered, so it is not waiting for a receipt either. A new entry is the
        // queue's tail and goes; a failed one keeps its place for the retry.
        if (retried) pending.failed = true;
        else {
          const queue = run.queues.get(mailbox);
          queue?.splice(queue.indexOf(pending), 1);
        }
        return;
      }
      // The failure callback already ran inside deliver: the cursor was rewound, keep it there.
      if (pending.failed) return;
      run.cursor.set(mailbox, stored.seq);
    }
    run.cursor.set(mailbox, highest);
  }

  /** Returns false when the notifier threw; a retry is scheduled (bounded). */
  #deliver(
    run: Run,
    notice: OwnerNotice,
    id: string,
    onDelivered: () => void,
    onFailed: (error: unknown) => void,
  ): boolean {
    try {
      this.#deps.notifier.deliver(notice, onDelivered, onFailed);
      return true;
    } catch (error) {
      this.#noteFailure(run, notice, id, error);
      return false;
    }
  }

  /**
   * The notifier accepted the call and later rejected the message: keep the record's queue entry,
   * but no longer count it processed, rewind the cursor so the next pass lists it again, and retry.
   */
  #failDelivery(
    run: Run,
    mailbox: MailboxId,
    pending: Pending,
    notice: OwnerNotice,
    error: unknown,
  ): void {
    pending.failed = true;
    pending.received = false;
    run.cursor.set(mailbox, Math.min(run.cursor.get(mailbox) ?? 0, pending.seq - 1));
    this.#noteFailure(run, notice, pending.id, error);
  }

  /** Counts one failed attempt of a record; schedules the bounded retry or alerts when spent. */
  #noteFailure(run: Run, notice: OwnerNotice, id: string, error: unknown): void {
    const { notifier, logger, settings } = this.#deps;
    const attempts = (run.attempts.get(id) ?? 0) + 1;
    run.attempts.set(id, attempts);
    const { deliveryMaxAttempts } = settings.mailbox;
    // Journal path: every reconcile scan retries a spent record, so past the bounded retries it
    // stays quiet until a receipt clears its count (one warning episode, not one a scan).
    if (!this.#deps.journal || attempts <= deliveryMaxAttempts)
      logger.warn("owner watcher: notifier rejected a notice", {
        id,
        attempts,
        error: errorText(error),
      });
    if (attempts < deliveryMaxAttempts) this.#scheduleRetry(run);
    else if (attempts === deliveryMaxAttempts) {
      notifier.alert(
        `pelegate could not deliver a ${notice.kind} notice from agent "${notice.from ?? "?"}" after ${attempts} tries: ${errorText(error)} It stays queued; it is tried again ${this.#deps.journal ? "at every reconcile scan (journal.reconcileMs), on the next change to that agent's mailbox" : "on the next mailbox change"} or when pi restarts, and list_agents shows the agent's state meanwhile.`,
        "error",
      );
    }
  }

  /**
   * A failed entry whose record is no longer listed (quarantined, deleted) can never be retried,
   * and would hold every later mark behind it: drop it and mark what it was blocking.
   */
  #dropVanished(run: Run, mailbox: MailboxId, records: StoredRecord[]): void {
    const queue = run.queues.get(mailbox);
    if (!queue?.some((p) => p.failed)) return;
    const listed = new Set(records.map((r) => r.record.id));
    const kept = queue.filter((p) => !p.failed || listed.has(p.id));
    if (kept.length === queue.length) return;
    run.queues.set(mailbox, kept);
    this.#flush(run, mailbox);
  }

  #enqueue(run: Run, mailbox: MailboxId, id: string, seq: number, received: boolean): Pending {
    const pending: Pending = { id, seq, received, failed: false };
    const queue = run.queues.get(mailbox);
    if (queue) queue.push(pending);
    else run.queues.set(mailbox, [pending]);
    return pending;
  }

  /** Starts a flush that only stop() waits for; it never rejects, a failure is logged and retried. */
  #flush(run: Run, mailbox: MailboxId): void {
    const flush = this.#flushMarks(run, mailbox)
      .catch((error: unknown) => {
        // A throwing logger must not leak a rejection from a flush nothing awaits.
        try {
          this.#deps.logger.error("owner watcher: marking processed records failed", {
            error: errorText(error),
          });
        } catch {}
      })
      .finally(() => run.flushes.delete(flush));
    run.flushes.add(flush);
  }

  /**
   * Mark the received records at the head of the mailbox's queue, in order. A failed save stops the
   * flush and retries on the next pass, so a later record is never marked before an earlier one.
   * One flush runs per mailbox: a call that arrives while a save is pending returns at once, and
   * the running flush reads the queue again after each save, so it marks what the call announced.
   * A record stays in the queue until its mark is durable, so a delivery pass in between neither
   * re-injects it nor releases the delivery lock.
   */
  async #flushMarks(run: Run, mailbox: MailboxId): Promise<void> {
    if (run.flushing.has(mailbox)) return;
    run.flushing.add(mailbox);
    let marked = false;
    try {
      // Read again each time: a pass can replace or drop the mailbox's queue during a save.
      for (
        let head = run.queues.get(mailbox)?.[0];
        head?.received;
        head = run.queues.get(mailbox)?.[0]
      ) {
        try {
          await this.#deps.store.markProcessed(mailbox, "owner", head.id);
        } catch (error) {
          this.#deps.logger.error("owner watcher: could not save the processed mark", {
            id: head.id,
            error: errorText(error),
          });
          this.#scheduleRetry(run);
          return;
        }
        const queue = run.queues.get(mailbox);
        const at = queue?.indexOf(head) ?? -1;
        if (at >= 0) queue!.splice(at, 1);
        marked = true;
      }
      if (run.queues.get(mailbox)?.length === 0) run.queues.delete(mailbox);
      this.#releaseIfIdle(run, mailbox);
    } finally {
      run.flushing.delete(mailbox);
      this.#noteMarked(mailbox, marked);
    }
  }

  /** Tells the root that marks were saved; a throwing callback must not break the flush. */
  #noteMarked(mailbox: MailboxId, marked: boolean): void {
    if (!marked) return;
    try {
      this.#deps.onMarked?.(mailbox);
    } catch (error) {
      this.#deps.logger.warn(
        "owner watcher: the status refresh after a processed mark failed; the status view updates on its next scan",
        { error: errorText(error) },
      );
    }
  }

  /** Release the mailbox's delivery lock once nothing of it waits for a mark. */
  #releaseIfIdle(run: Run, mailbox: MailboxId): void {
    if (run.passing.has(mailbox) || (run.queues.get(mailbox)?.length ?? 0) > 0) return;
    run.claims.get(mailbox)?.();
    run.claims.delete(mailbox);
  }

  #scheduleRetry(run: Run): void {
    if (run.retry) return;
    run.retry = run.guard.setTimeout(() => {
      run.retry = undefined;
      this.#sync(run);
    }, this.#deps.settings.mailbox.deliveryRetryMs);
  }

  #retryMarks(run: Run, mailbox: MailboxId): void {
    this.#flush(run, mailbox);
  }

  #askIsStale(
    ask: Extract<AnyRecord, { kind: "ask" }>,
    batch: readonly StoredRecord[],
    replies: readonly StoredRecord[],
  ): boolean {
    const answered = replies.some((r) => r.record.kind === "reply" && r.record.askId === ask.id);
    const settled = batch.some(
      (r) => r.record.kind === "result" && r.record.requestId === ask.requestId,
    );
    return answered || settled;
  }

  /**
   * A held call that was answered, or whose call already ended (expired, withdrawn, approved) or whose
   * request has a result, no longer waits: its notice is not delivered (an answer is not asked for twice).
   */
  #approvalIsStale(
    approval: Extract<AnyRecord, { kind: "approvalRequest" }>,
    batch: readonly StoredRecord[],
    outcomes: ReadonlySet<string>,
  ): boolean {
    return (
      outcomes.has(approval.id) ||
      batch.some((r) => r.record.kind === "result" && r.record.requestId === approval.requestId)
    );
  }

  /** The approval ids that no longer wait: answered, or recorded as ended in the child's state. */
  #approvalOutcomes(mailbox: MailboxId): ReadonlySet<string> {
    const ended = new Set<string>();
    try {
      for (const stored of this.#deps.store.list(mailbox, ["approvalAnswer"]))
        if (stored.record.approvalId !== undefined) ended.add(stored.record.approvalId);
      const last = this.#deps.store.readState(mailbox)?.lastApproval;
      if (last) ended.add(last.id);
    } catch {
      // Unreadable: the notice is shown; the owner's answer is checked again when it is sent.
    }
    return ended;
  }

  /** Undefined when the requests cannot be read: the result is then shown without the match note. */
  #requestThreads(mailbox: MailboxId): ReturnType<typeof correlate> | undefined {
    try {
      return correlate(this.#deps.store.list(mailbox, ["request"]).map((r) => r.record));
    } catch {
      return undefined;
    }
  }

  #replies(mailbox: MailboxId): StoredRecord[] {
    try {
      return this.#deps.store.list(mailbox, ["reply"]);
    } catch {
      return [];
    }
  }

  /** One alert and one attention notice per quarantined record; see the header. */
  #reportRejected(label: string, rejected: readonly RejectedRecord[]): void {
    for (const r of rejected) {
      const text = `Agent "${label}" wrote a ${r.kind} record (${r.file}) that pelegate could not read: ${r.cause} The file was moved to ${r.quarantinedTo}, so that ${r.kind} (a result or message from the child) was lost. Inspect the file, then ask the agent to send it again, or resume or stop the agent; its other messages are delivered as normal.`;
      this.#deps.logger.error("owner watcher: quarantined an unreadable mailbox record", {
        label,
        file: r.file,
        cause: r.cause,
      });
      this.#notify(label, text);
    }
  }

  #notify(label: string, text: string): void {
    const { notifier, logger } = this.#deps;
    notifier.alert(text, "error");
    try {
      notifier.deliver({ kind: "attention", from: label, wake: true, content: text });
    } catch (error) {
      logger.warn("owner watcher: could not deliver the attention notice", {
        error: errorText(error),
      });
    }
  }

  /** One alert and one attention notice per distinct problem (FM-07). */
  #reportProblem(run: Run, mailbox: MailboxId, label: string, message: string): void {
    this.#reports += 1;
    if (run.problems.get(mailbox) === message) return;
    run.problems.set(mailbox, message);
    this.#deps.logger.error("owner watcher: unreadable mailbox record", { label, message });
    const text = `Agent "${label}" has a mailbox record pelegate cannot read, so its later messages are held back. ${message}`;
    this.#notify(label, text);
  }
}

function requestKnown(
  threads: ReturnType<typeof correlate> | undefined,
  requestId: string,
): boolean {
  return threads === undefined || threads.get(requestId)?.request !== undefined;
}

function lazy<T>(make: () => T): () => T {
  let value: { v: T } | undefined;
  return () => (value ??= { v: make() }).v;
}
