// The owner-side watcher: delivers child-to-owner records (ask, ownerMessage, result and any other
// kind whose delivery policy names the owner and `notify` injection) through the Notifier.
//
// Decisions:
// - Delivery is at-least-once with dedupe by record id (amendments A9, R4). A record is marked
//   processed (side "owner") only after `Notifier.deliver` returned. A throw leaves it unprocessed,
//   holds every later record of that mailbox (sequence order is kept), and retries on the next
//   mailbox change or after `mailbox.deliveryRetryMs`, up to `mailbox.deliveryMaxAttempts` timed
//   retries; then the owner is alerted and only a change or a restart retries again.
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
// - A record the store cannot read (corrupt JSON, over its size limit) makes `list` throw naming
//   the file. The loop survives, the owner gets one alert and one attention notice per distinct
//   problem (FM-07), and the mailbox resumes when the file is removed.
//   TODO(owner-poison-record): P2. The store has no per-record skip or `rejected/` quarantine, so
//   one unreadable record holds back the later records of its mailbox until the file is removed.
//   Proposed store change: `list(mailbox, kinds, { onInvalid })` that reports and skips, plus a
//   `quarantine(mailbox, file)` that moves it to `rejected/`.
//   The fix must quarantine a bad record out of to-owner rather than skip it in place, because
//   retention (`#hasUnprocessedResult` in the store) assumes a later record is never marked
//   while an earlier result is undelivered.
// - After a Notifier that buffers (the CoalescingNotifier) returns, the notice is only in memory
//   until its window closes; a crash inside that window loses it (see owner-notices.ts).
// - A fenced child (its owner is stopping it, shared/reap.ts) delivers nothing; see #drainMailbox.
// - Two pi processes may run on one owner session id. Deliver plus mark is done under
//   `claimDelivery(mailbox)` (a cross-process lock supplied by the root) with the processed set read
//   after the lock is taken, so the second process sees the first's mark and skips the record. A
//   crash between deliver and mark still repeats the record (at-least-once). When the lock is held
//   elsewhere the pass is retried after `mailbox.deliveryRetryMs`.

import { correlate } from "../core/correlation.ts";
import { inSequence, kindIndex, planDelivery } from "../core/delivery.ts";
import { KINDS } from "../kinds/registry.ts";
import type { AnyKindDef } from "../kinds/contract.ts";
import type { AnyRecord, KindName, StoredRecord } from "../ports/records.ts";
import type { Notifier, OwnerNotice, TimerHandle, Unsubscribe } from "../ports/runtime.ts";
import type { Lifecycle } from "../ports/services.ts";
import type { MailboxId, MailboxStore } from "../ports/store.ts";
import type { CommonDeps } from "./shared/deps.ts";
import { LifecycleGuard } from "./shared/lifecycle-guard.ts";
import { listOwnedAgents } from "./shared/owned-agents.ts";
import { isFenced } from "./shared/stop-fence.ts";
import { formatOwnerRecord } from "./messaging-format.ts";

export interface OwnerWatcherDeps extends CommonDeps {
  store: MailboxStore;
  notifier: Notifier;
  /** Kind registry; default: the shipped KINDS. */
  kinds?: readonly AnyKindDef[];
  /**
   * Takes the cross-process delivery lock of one mailbox and returns its release, or undefined
   * when another process holds it. Absent: deliveries are not serialized across processes.
   */
  claimDelivery?: (mailbox: MailboxId) => (() => void) | undefined;
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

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
  /** Records delivered whose processed mark could not be saved yet: id -> mailbox. */
  readonly unmarked = new Map<string, MailboxId>();
  /** Open problem per mailbox, so a repeated failure is reported once. */
  readonly problems = new Map<MailboxId, string>();
  retry?: TimerHandle;
  constructor(guard: LifecycleGuard) {
    this.guard = guard;
  }
}

export class OwnerWatcher implements Lifecycle {
  readonly #deps: OwnerWatcherDeps;
  readonly #kinds: readonly AnyKindDef[];
  readonly #ownerKinds: KindName[];
  #run?: Run;

  constructor(deps: OwnerWatcherDeps) {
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
    run.guard.own(store.watchAll(run.guard.callback(() => this.#sync(run))));
    run.guard.own(() => {
      for (const unsubscribe of run.subscriptions.values()) unsubscribe();
      run.subscriptions.clear();
    });
    try {
      this.#sync(run);
    } catch (error) {
      // The subscription stays; the next mailbox change retries.
      logger.error("owner watcher: first scan failed", { error: errorText(error) });
      this.#deps.notifier.alert(
        `pelegate could not read this session's agent mailboxes: ${errorText(error)} Fix the problem named above; delivery resumes on the next mailbox change.`,
        "error",
      );
    }
  }

  async stop(): Promise<void> {
    const run = this.#run;
    this.#run = undefined;
    run?.guard.dispose();
  }

  /** Reconcile the per-mailbox watchers with the owned mailboxes, then drain each. */
  #sync(run: Run): void {
    if (run.guard.disposed) return;
    const { store, identity } = this.#deps;
    const { entries } = listOwnedAgents(store, identity);
    const live = new Set(entries.map((entry) => entry.mailbox));
    for (const [mailbox, unsubscribe] of run.subscriptions) {
      if (live.has(mailbox)) continue;
      unsubscribe();
      run.subscriptions.delete(mailbox);
      run.cursor.delete(mailbox);
      run.runIds.delete(mailbox);
      run.labels.delete(mailbox);
      run.problems.delete(mailbox);
    }
    for (const mailbox of live) {
      if (run.subscriptions.has(mailbox)) continue;
      run.subscriptions.set(
        mailbox,
        store.watch(
          mailbox,
          run.guard.callback(() => this.#drain(run, mailbox)),
        ),
      );
    }
    for (const mailbox of live) this.#drain(run, mailbox);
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
        `Reading or delivering this mailbox failed: ${errorText(error)} Fix or remove the file it names; delivery resumes on the next mailbox change.`,
      );
    }
  }

  #drainMailbox(run: Run, mailbox: MailboxId): void {
    const { store, identity } = this.#deps;
    // Our owner is stopping us and our subtree (the stop fence): hold our children's records, so
    // a "child exited" result cannot wake us into respawning it. A resume starts a fresh process
    // without the fence, and the held records are delivered then.
    if (isFenced(store, identity)) return;
    this.#retryMarks(run, mailbox);
    const state = store.readState(mailbox);
    // Not ours any more (state rewritten for another owner session): nothing to deliver.
    if (!state || state.ownerSessionId !== identity.sessionId) return;
    const label = state.label;
    run.labels.set(mailbox, label);
    // The mailbox was removed and recreated for a new run between two passes: its sequence numbers
    // start again at 1, so the old cursor would skip them.
    if (run.runIds.get(mailbox) !== state.runId) {
      if (run.runIds.has(mailbox)) run.cursor.delete(mailbox);
      run.runIds.set(mailbox, state.runId);
    }

    let records: StoredRecord[];
    try {
      records = store.list(mailbox, this.#ownerKinds, { afterSeq: run.cursor.get(mailbox) ?? 0 });
    } catch (error) {
      this.#reportProblem(run, mailbox, label, errorText(error));
      return;
    }
    if (records.length === 0) {
      run.problems.delete(mailbox);
      return;
    }

    // Held across the processed read, the deliveries and their marks, so a second process on this
    // session id waits for our marks instead of delivering the same records.
    let release: (() => void) | undefined;
    try {
      release = this.#deps.claimDelivery?.(mailbox);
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
    // Cleared only once the lock is taken, so a lock failure retried on the timer reports once.
    run.problems.delete(mailbox);
    try {
      this.#deliverRecords(run, mailbox, label, records);
    } finally {
      release?.();
    }
  }

  #deliverRecords(run: Run, mailbox: MailboxId, label: string, records: StoredRecord[]): void {
    const { store, settings } = this.#deps;
    const index = kindIndex(this.#kinds);
    const processed = new Set(
      records
        .filter((r) => store.isProcessed(mailbox, "owner", r.record.id))
        .map((r) => r.record.id),
    );
    for (const id of run.unmarked.keys()) processed.add(id);
    const plan = planDelivery(
      records,
      "owner",
      index,
      { idle: true, completionPending: false },
      processed,
    );
    const requests = lazy(() => this.#requestThreads(mailbox));
    const replies = lazy(() => this.#replies(mailbox));
    const highest = inSequence(records, index).at(-1)!.seq;
    for (const { stored } of plan.deliver) {
      if (run.guard.disposed) return;
      const record = stored.record;
      if (record.kind === "ask" && this.#askIsStale(record, records, replies())) {
        this.#mark(run, mailbox, record.id);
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
      if (!this.#deliver(run, notice, record.id)) return;
      this.#mark(run, mailbox, record.id);
      run.attempts.delete(record.id);
      run.cursor.set(mailbox, stored.seq);
    }
    run.cursor.set(mailbox, highest);
  }

  /** Returns false when the notifier threw; a retry is scheduled (bounded). */
  #deliver(run: Run, notice: OwnerNotice, id: string): boolean {
    const { notifier, logger, settings } = this.#deps;
    try {
      notifier.deliver(notice);
      return true;
    } catch (error) {
      const attempts = (run.attempts.get(id) ?? 0) + 1;
      run.attempts.set(id, attempts);
      logger.warn("owner watcher: notifier rejected a notice", {
        id,
        attempts,
        error: errorText(error),
      });
      const { deliveryMaxAttempts, deliveryRetryMs } = settings.mailbox;
      if (attempts < deliveryMaxAttempts) {
        if (!run.retry) {
          run.retry = run.guard.setTimeout(() => {
            run.retry = undefined;
            this.#sync(run);
          }, deliveryRetryMs);
        }
      } else if (attempts === deliveryMaxAttempts) {
        notifier.alert(
          `pelegate could not deliver a ${notice.kind} notice from agent "${notice.from ?? "?"}" after ${attempts} tries: ${errorText(error)} It stays queued; it is tried again on the next mailbox change or when pi restarts, and list_agents shows the agent's state meanwhile.`,
          "error",
        );
      }
      return false;
    }
  }

  /** Persist the processed mark; when that fails remember it in memory and retry on the next pass. */
  #mark(run: Run, mailbox: MailboxId, id: string): void {
    try {
      this.#deps.store.markProcessed(mailbox, "owner", id);
      run.unmarked.delete(id);
    } catch (error) {
      run.unmarked.set(id, mailbox);
      this.#deps.logger.error("owner watcher: could not save the processed mark", {
        id,
        error: errorText(error),
      });
      this.#scheduleRetry(run);
    }
  }

  #scheduleRetry(run: Run): void {
    if (run.retry) return;
    run.retry = run.guard.setTimeout(() => {
      run.retry = undefined;
      this.#sync(run);
    }, this.#deps.settings.mailbox.deliveryRetryMs);
  }

  #retryMarks(run: Run, mailbox: MailboxId): void {
    for (const [id, owner] of run.unmarked) {
      if (owner === mailbox) this.#mark(run, mailbox, id);
    }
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

  /** One alert and one attention notice per distinct problem (FM-07). */
  #reportProblem(run: Run, mailbox: MailboxId, label: string, message: string): void {
    if (run.problems.get(mailbox) === message) return;
    run.problems.set(mailbox, message);
    const { notifier, logger } = this.#deps;
    logger.error("owner watcher: unreadable mailbox record", { label, message });
    const text = `Agent "${label}" has a mailbox record pelegate cannot read, so its later messages are held back. ${message}`;
    notifier.alert(text, "error");
    try {
      notifier.deliver({ kind: "attention", from: label, wake: true, content: text });
    } catch (error) {
      logger.warn("owner watcher: could not deliver the attention notice", {
        error: errorText(error),
      });
    }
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
