// Peers (design section 6): top-level pi sessions running inside herdr-core list each other by hc
// labels, and those of one core exchange messages through file inboxes. This is not
// delegation: peers are independent sessions, nobody owns anybody, and there is no supervision,
// presence lease or transport (herdsman's peer federation is not ported; ssh peers are deferred).
//
// Decisions:
// - Availability: peers need a top-level session (not a delegated child), `peers.enabled`, and a
//   trusted HC_TERMINAL_ID (SelfIdentity.terminalId). Otherwise every method returns
//   `peers_unavailable` naming which condition failed, and `start` does nothing.
// - `start` labels this session's own terminal `pelegate.peer=<sessionId>`, `pelegate.peer.name`
//   and `pelegate.peer.cwd`, watches `<dataRoot>/peers/<sessionId>`, and schedules the peer GC
//   every `mailbox.gcIntervalMs` (once soon after start). Labels are retried more often than the
//   dead-inbox grace, independently of GC, so a briefly unlabelled live session can be listed
//   again before its inbox is eligible for removal. `stop`
//   removes the labels (best effort, never throws) and is idempotent; a `stop` that races a
//   `start` still removes labels the start set after it (amendment R1).
// - `list` reads `terminal.list` (live terminals only) and keeps those carrying a non-empty
//   `pelegate.peer`, excluding this session by session id and by terminal. hc's label filter
//   matches exact values only, so the presence check is made here.
// - hc also lists the terminals of every connected machine, addressed `<machine>/tN`. Those peers are
//   listed with their machine, and `message` refuses them: their inbox is normally in another data
//   root, so a record written here would never be read (#378). The address decides, so a second core
//   on this machine is refused too, even with a shared data root. A session reached both directly and
//   through a machine (one that leads back to this core) is listed once, by its direct address.
// - `message` resolves the peer by exact session id first, then by exact name; a name shared by
//   several live peers is `invalid_request` listing every candidate. The text limit is checked
//   before the write (`peers.messageMaxBytes`), and the store enforces it again together with
//   `peers.recordMaxBytes`.
// - Delivery is at-least-once with dedupe by record id (amendments A9, R4): a record is marked
//   processed (side `peer`) only on the notifier's delivery receipt, once the message is in this
//   session (a notice held for a dialog, or queued in pi's memory for a running turn, is not yet).
//   While it waits it is not sent again, and neither is any later record: peer messages arrive in
//   inbox order, one in flight at a time, and the receipt sends the next from the queue the last
//   listing built, without listing the inbox again; only an inbox change, or a queue that ran out,
//   lists for records after the last one seen (#188). A failure, whether a throw
//   or one reported later (`onFailed`, such as a queued notice that Escape dropped), keeps it and
//   every later record queued and retries after `mailbox.deliveryRetryMs`, up to
//   `mailbox.deliveryMaxAttempts` timed retries, then alerts once; a later inbox change or a restart retries again. Processed ids
//   persist in the inbox, so a restarted watcher does not deliver a record twice.
// - Delivered text goes through the shared sender envelope as `peer:<name>` (amendment R14), with
//   the not-user-approval notice. The name is the sender's own claim, carried in the record; the
//   inbox is private to this user, so it is not cross-checked against hc labels.
//   TODO(#47): P3. Verify `fromSessionId` against the sender terminal's
//   `pelegate.peer` label before delivery if peers ever span users or machines.
// - A record addressed to another session (`toSessionId`) is not delivered; it is marked
//   processed and logged, so it cannot block the inbox.

import type {
  HcBackend,
  HcLabels,
  HcListResult,
  HcMachine,
  HcMethodName,
  HcTerminal,
} from "../ports/hc.ts";
import type { PeerMessageRecord, StoredRecord } from "../ports/records.ts";
import type { Notifier, OwnerNotice, TimerHandle, Unsubscribe } from "../ports/runtime.ts";
import type {
  Outcome,
  PeerInfo,
  PeerListing,
  PeerMessageReceipt,
  PeerMessageRequest,
  PeerService,
} from "../ports/services.ts";
import type { MailboxId, MailboxStore } from "../ports/store.ts";
import { peerMessage } from "../kinds/peer-message.ts";
import { peerLabelRetryIntervalMs } from "../settings/sections/peers.ts";
import type { CommonDeps } from "./shared/deps.ts";
import { envelope, inlineText } from "./shared/envelope.ts";
import { isHcError, isHcUnreachableKind } from "./shared/hc-errors.ts";
import { LifecycleGuard } from "./shared/lifecycle-guard.ts";
import { fail, ok, type Failure } from "./shared/outcome.ts";
import { traced } from "./shared/trace.ts";

export const LABEL_PEER = "pelegate.peer";
export const LABEL_PEER_NAME = "pelegate.peer.name";
export const LABEL_PEER_CWD = "pelegate.peer.cwd";

/** Result of one peer-inbox sweep (store/peer-gc.ts implements the collector). */
export interface PeerGcReport {
  removedInboxes: string[];
  removedMessages: number;
  issues: string[];
}

/** The store-side sweep; implemented by FilePeerInboxCollector in store/peer-gc.ts. */
export interface PeerInboxCollector {
  /** Records the hc core a session runs under in its inbox; returns the problem if it could not. */
  markCore(sessionId: string, coreId: string): string | undefined;
  /** Forgets the recorded core, so that no core judges the inbox dead early; returns the problem if it could not. */
  unmarkCore(sessionId: string): string | undefined;
  collect(input: {
    liveSessionIds: ReadonlySet<string>;
    coreId: string;
    olderThan: number;
    deadBefore: number;
  }): PeerGcReport;
  /** `collect` in steps: yields before every inbox after the first, holding nothing, then returns the report. */
  collectBatches(input: {
    liveSessionIds: ReadonlySet<string>;
    coreId: string;
    olderThan: number;
    deadBefore: number;
  }): Generator<void, PeerGcReport, void>;
}

export interface PeerServiceDeps extends CommonDeps {
  hc: Pick<HcBackend, "list" | "label" | "serverStatus">;
  store: MailboxStore;
  notifier: Notifier;
  collector: PeerInboxCollector;
  /** This session's display name (pi's session name); defaults to the last segment of the cwd. */
  sessionName?: () => string | undefined;
}

/**
 * The mailbox store's file errors end in advice for agent mailboxes (`stop_agent`); a peer inbox
 * has none. Alternatives that apply to any file ("fix its permissions", "raise ... setting") stay.
 */
export const withoutAgentAdvice = (text: string): string =>
  text.replace(/;\s*remove the mailbox with stop_agent(?: or ([^;]*))?$/, (_m, other?: string) =>
    other ? `; ${other}.` : ".",
  );

const CONTROL = /\p{Cc}+/gu;
const encoder = new TextEncoder();
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** One started run; a restart builds a new one, so stale callbacks stay dead (R1). */
class Run {
  readonly guard: LifecycleGuard;
  labelled = false;
  labelHealthy = false;
  labelAttempted = false;
  labeling?: Promise<void>;
  labelProblem?: string;
  coreMarkProblem?: string;
  cleanupProblems = new Set<string>();
  gcRunning = false;
  attempts = new Map<string, number>();
  /** Records delivered whose processed mark is being saved or could not be saved yet. */
  unmarked = new Set<string>();
  /** Marks being saved right now, so the retry pass does not start a second save for one id. */
  marking = new Set<string>();
  /** The saves queued so far, one at a time (a mailbox lock is not contended with itself); stop() waits for it. */
  saveChain: Promise<void> = Promise.resolve();
  /** Records handed to the notifier that wait for its receipt or failure; not sent again meanwhile. */
  inflight = new Set<string>();
  /** Unprocessed records from the last listing, oldest first; a receipt advances it without listing again. */
  pending: StoredRecord<"peerMessage">[] = [];
  /** The newest record of the last listing; a later listing parses only records after it while it exists. */
  last?: { id: string; seq: number };
  /** Set by the inbox watch and when a listing failed: the next drain lists for new records. */
  rescan = true;
  /** True while #drain runs, so a receipt fired inside `deliver` does not start a nested drain. */
  draining = false;
  problem?: string;
  retry?: TimerHandle;
  unwatch?: Unsubscribe;
  constructor(guard: LifecycleGuard) {
    this.guard = guard;
  }
}

export class PeerServiceImpl implements PeerService {
  readonly #d: PeerServiceDeps;
  #run?: Run;

  constructor(deps: PeerServiceDeps) {
    this.#d = deps;
  }

  // -- lifecycle -----------------------------------------------------------------------------

  async start(signal?: AbortSignal): Promise<void> {
    if (this.#run || signal?.aborted || this.#unavailable()) return;
    const { clock, logger, store, settings, identity, notifier, collector } = this.#d;
    // The recorded core may be one this session has left, and the first sweep that records the
    // current one can fail or never run (#379). Unknown needs no hc and keeps the inbox longer.
    const stale = collector.unmarkCore(identity.sessionId);
    if (stale !== undefined) notifier.alert(inlineText(stale), "warning");
    const run = new Run(new LifecycleGuard("peers", clock, logger));
    this.#run = run;
    const inbox = store.peerInbox(identity.sessionId);
    run.unwatch = store.watch(
      inbox,
      run.guard.callback(() => {
        run.rescan = true;
        this.#drain(run);
      }),
    );
    run.guard.own(() => run.unwatch?.());
    run.guard.setInterval(() => this.#sweep(run), settings.mailbox.gcIntervalMs);
    run.guard.setInterval(
      () => this.#label(run),
      peerLabelRetryIntervalMs(settings.mailbox.gcIntervalMs, settings.peers.deadInboxGraceMs),
    );
    await this.#label(run);
    if (run.guard.disposed) return;
    run.guard.setTimeout(() => this.#sweep(run), 0);
    this.#drain(run);
  }

  async stop(): Promise<void> {
    const run = this.#run;
    if (!run) return;
    this.#run = undefined;
    run.guard.dispose();
    await run.saveChain;
    if (!run.labelled) return;
    run.labelled = false;
    await this.#unlabel();
  }

  // -- list ----------------------------------------------------------------------------------

  list(signal?: AbortSignal): Promise<Outcome<PeerListing>> {
    return traced(this.#d, "peers", "list", async () => {
      const unavailable = this.#unavailable();
      if (unavailable) return unavailable;
      const peers = await this.#livePeers(signal);
      return peers.ok
        ? ok({ peers: peers.value.others, disconnected: peers.value.disconnected })
        : peers;
    });
  }

  // -- message -------------------------------------------------------------------------------

  message(request: PeerMessageRequest, signal?: AbortSignal): Promise<Outcome<PeerMessageReceipt>> {
    return traced(this.#d, "peers", "message", async () => {
      const unavailable = this.#unavailable();
      if (unavailable) return unavailable;
      const { identity, settings, store, ids, clock } = this.#d;
      const target = request.peer.trim();
      if (target === "")
        return fail(
          "invalid_request",
          "The `peer` parameter is empty.",
          "Call list_peers and pass a peer's session id or name.",
        );
      if (request.message.trim() === "")
        return fail(
          "invalid_request",
          "The message is empty.",
          "Call message_peer again with the text the peer needs.",
        );
      if (target === identity.sessionId)
        return fail(
          "invalid_request",
          `"${target}" is this session; a session cannot message itself.`,
          "Call list_peers and choose another session.",
        );

      const peers = await this.#livePeers(signal);
      if (!peers.ok) return peers;
      const resolved = resolvePeer(peers.value.others, target, peers.value.disconnected);
      if (!resolved.ok) return resolved;
      const peer = resolved.value;
      if (peer.machine !== undefined)
        return fail(
          "invalid_request",
          `Peer "${peer.name}" (session ${peer.sessionId}, terminal ${peer.terminalId}) runs under another hc core, "${peer.machine}", and messages cannot reach sessions there; nothing was sent.`,
          "Do not retry. Continue without this peer, or ask the user to pass the message on.",
        );
      // After the refusal above: the advice to send a file path suits only a peer of this core.
      const size = encoder.encode(request.message).length;
      const limit = settings.peers.messageMaxBytes;
      if (size > limit)
        return fail(
          "too_large",
          `The message is ${size} bytes, over the peers.messageMaxBytes limit of ${limit}.`,
          "Shorten the message, or put the details in a file the peer can read and send its path.",
          { limit, actual: size },
        );

      const record: PeerMessageRecord = {
        version: 1,
        id: ids.uuid(),
        runId: identity.sessionId,
        ownerSessionId: identity.sessionId,
        scopeId: identity.scopeId,
        label: this.#name(),
        ...(identity.terminalId !== undefined ? { terminalId: identity.terminalId } : {}),
        createdAt: clock.now(),
        kind: "peerMessage",
        fromSessionId: identity.sessionId,
        fromName: this.#name(),
        fromCwd: identity.cwd,
        toSessionId: peer.sessionId,
        text: request.message,
      };
      let inbox: MailboxId;
      try {
        inbox = store.peerInbox(peer.sessionId);
        await store.append(inbox, peerMessage.name, record);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === "RECORD_TOO_LARGE")
          return fail(
            "too_large",
            errorText(error),
            "Shorten the message, or put the details in a file the peer can read and send its path.",
          );
        if (code === "PATH_UNMANAGED")
          return fail(
            "io",
            `Peer "${peer.name}" is labelled with a session id that is malformed: ${errorText(error)}`,
            "Ask that peer's user to restart pi in its terminal so it labels itself again, then call list_peers and send again; sending cannot succeed meanwhile.",
          );
        return fail(
          "io",
          `Writing the message to peer "${peer.name}" (session ${peer.sessionId}) failed: ${errorText(error)}`,
          "Fix the problem named above (permissions or disk space under the pelegate data directory), then send again.",
        );
      }
      return ok({ peer, recordId: record.id });
    });
  }

  // -- GC ------------------------------------------------------------------------------------

  /**
   * One peer-inbox sweep: lists live labelled terminals, then removes processed messages older
   * than `mailbox.retentionMs` and inboxes of sessions that are gone. The core's id goes with the
   * list, because a session missing from it is only known to be gone if it ran under this core
   * (#379). Unavailable outside hc.
   */
  async collectGarbage(signal?: AbortSignal): Promise<Outcome<PeerGcReport>> {
    return this.#collectGarbage(signal, (coreId) => this.#markSelf(coreId));
  }

  async #collectGarbage(
    signal: AbortSignal | undefined,
    mark: (coreId: string) => string | undefined,
  ): Promise<Outcome<PeerGcReport>> {
    return traced(this.#d, "peers", "gc", async () => {
      const unavailable = this.#unavailable();
      if (unavailable) return unavailable;
      const peers = await this.#livePeers(signal);
      if (!peers.ok) return peers;
      const { clock, settings, identity, collector, hc } = this.#d;
      let coreId: string;
      try {
        coreId = (await hc.serverStatus(signal)).core.id;
      } catch (error) {
        return hcFailure("server.status", error);
      }
      const unmarked = mark(coreId);
      const live = new Set(peers.value.all.map((p) => p.sessionId));
      live.add(identity.sessionId);
      const now = clock.now();
      const sweep = collector.collectBatches({
        liveSessionIds: live,
        coreId,
        olderThan: now - settings.mailbox.retentionMs,
        deadBefore: now - settings.peers.deadInboxGraceMs,
      });
      // A turn for the event loop between inboxes; the sweep holds nothing while it waits.
      for (let step = sweep.next(); ; step = sweep.next()) {
        if (step.done) {
          if (unmarked !== undefined && !step.value.issues.includes(unmarked))
            step.value.issues.push(unmarked);
          return ok(step.value);
        }
        await clock.sleep(0, signal);
      }
    });
  }

  async #sweep(run: Run): Promise<void> {
    if (run.guard.disposed || run.gcRunning) return;
    run.gcRunning = true;
    try {
      // The mark's problem is reported apart from the cleanup's, so that a successful mark from
      // here or from a label retry ends it and the next failure is reported again. The label can
      // fail while serverStatus is in flight, so its state is read at the write (#460).
      const outcome = await this.#collectGarbage(run.guard.signal, (coreId) => {
        if (run.labelHealthy && !run.guard.disposed)
          this.#reportCoreMarkProblem(run, this.#markSelf(coreId));
        return undefined;
      });
      if (run.guard.disposed) return;
      if (!outcome.ok) {
        this.#d.logger.warn("peer cleanup skipped; it is retried at the next interval", {
          code: outcome.error.code,
          message: outcome.error.message,
        });
        return;
      }
      const currentProblems = new Set(outcome.value.issues);
      // An unsafe peers root stops the mark and the cleanup with the same words.
      if (run.coreMarkProblem !== undefined) currentProblems.delete(run.coreMarkProblem);
      for (const issue of currentProblems)
        if (!run.cleanupProblems.has(issue)) this.#d.notifier.alert(inlineText(issue), "warning");
      run.cleanupProblems = currentProblems;
    } finally {
      run.gcRunning = false;
    }
  }

  // -- labels --------------------------------------------------------------------------------

  async #label(run: Run): Promise<void> {
    if (run.labeling) return run.labeling;
    const labeling = this.#labelOnce(run);
    run.labeling = labeling;
    try {
      await labeling;
    } finally {
      if (run.labeling === labeling) run.labeling = undefined;
    }
  }

  async #labelOnce(run: Run): Promise<void> {
    const { hc, identity, notifier, logger } = this.#d;
    const previousAttempt = run.labelAttempted;
    run.labelAttempted = true;
    const terminal = identity.terminalId!;
    const labels: HcLabels = {
      [LABEL_PEER]: identity.sessionId,
      [LABEL_PEER_NAME]: this.#name(),
      [LABEL_PEER_CWD]: identity.cwd,
    };
    try {
      await hc.label(terminal, labels, run.guard.signal);
    } catch (error) {
      if (run.guard.disposed) return;
      run.labelHealthy = false;
      const unmarked = this.#d.collector.unmarkCore(identity.sessionId);
      this.#reportCoreMarkProblem(run, unmarked);
      const message = errorText(error);
      logger.warn("peers: could not label this terminal", { terminal, error: message });
      if (run.labelProblem !== message) {
        run.labelProblem = message;
        notifier.alert(
          `pelegate could not label terminal ${terminal} as a peer (${message}), so other sessions cannot list this one. Start or reconnect herdr-core (hc server start); pelegate keeps retrying.`,
          "warning",
        );
      }
      return;
    }
    run.labelProblem = undefined;
    if (run.guard.disposed) {
      // stop() ran while the label call was in flight: undo what it just set.
      await this.#unlabel();
      return;
    }
    run.labelled = true;
    run.labelHealthy = true;
    // The first successful label is followed by the startup sweep, which creates the mark.
    // Renew on retries so a frequent successful relabel cannot leave that mark stale.
    if (previousAttempt) await this.#refreshCoreMark(run);
  }

  async #refreshCoreMark(run: Run): Promise<void> {
    const { hc, identity, collector, logger } = this.#d;
    try {
      const { core } = await hc.serverStatus(run.guard.signal);
      if (run.guard.disposed || !run.labelHealthy) return;
      this.#reportCoreMarkProblem(run, this.#markSelf(core.id));
    } catch (error) {
      if (run.guard.disposed || !run.labelHealthy) return;
      // A stale mark is more dangerous than no mark: unknown-core inboxes get the longer
      // retention. The next healthy sweep can mark this session again.
      this.#reportCoreMarkProblem(run, collector.unmarkCore(identity.sessionId));
      logger.warn("peers: could not refresh this terminal's core mark", {
        error: errorText(error),
      });
    }
  }

  #reportCoreMarkProblem(run: Run, problem: string | undefined): void {
    if (problem === undefined) {
      run.coreMarkProblem = undefined;
      return;
    }
    if (run.coreMarkProblem === problem) return;
    run.coreMarkProblem = problem;
    this.#d.notifier.alert(inlineText(problem), "warning");
  }

  /** Writes this session's core mark; returns the problem if it could not. */
  #markSelf(coreId: string): string | undefined {
    const { collector, identity } = this.#d;
    const problem = collector.markCore(identity.sessionId, coreId);
    // The old mark would leave the inbox on the short dead grace; without one it is kept for
    // mailbox.retentionMs. A removal that fails too is part of the same problem, so only the
    // write is reported.
    if (problem !== undefined) collector.unmarkCore(identity.sessionId);
    else if (this.#run) this.#run.coreMarkProblem = undefined;
    return problem;
  }

  async #unlabel(): Promise<void> {
    const { hc, identity, logger } = this.#d;
    const terminal = identity.terminalId;
    if (terminal === undefined) return;
    try {
      await hc.label(terminal, { [LABEL_PEER]: "", [LABEL_PEER_NAME]: "", [LABEL_PEER_CWD]: "" });
    } catch (error) {
      // The terminal or the core may already be gone; a stale label on a finished terminal is
      // ignored by list (live terminals only).
      logger.warn("peers: could not remove this terminal's peer labels", {
        terminal,
        error: errorText(error),
      });
    }
  }

  // -- delivery ------------------------------------------------------------------------------

  #drain(run: Run): void {
    if (run.guard.disposed || run.draining) return;
    run.draining = true;
    try {
      this.#drainInOrder(run);
    } finally {
      run.draining = false;
    }
  }

  #drainInOrder(run: Run): void {
    const { store, identity, notifier, logger } = this.#d;
    const inbox = store.peerInbox(identity.sessionId);
    for (const id of run.unmarked) void this.#mark(run, inbox, id);
    let processed: ReadonlySet<string> | undefined;
    try {
      // A listing only when the watch fired or the cached queue ran out: a receipt, a retry or
      // the next record of a burst advances the queue without one (#188). Sequence numbers grow
      // while the inbox lives, so a record appended meanwhile is after everything queued and
      // `afterSeq` parses only those. A removed and recreated inbox restarts at 1, so the listing
      // is complete unless the newest record seen is still there.
      if (run.rescan || run.pending.length === 0) {
        const { last } = run;
        const intact =
          last !== undefined && store.read(inbox, peerMessage.name, last.id) !== undefined;
        const fresh = store.list(inbox, [peerMessage.name], intact ? { afterSeq: last.seq } : {});
        if (intact) for (const record of fresh) run.pending.push(record);
        else run.pending = fresh;
        const newest = fresh[fresh.length - 1];
        if (newest) run.last = { id: newest.record.id, seq: newest.seq };
        else if (!intact) run.last = undefined;
        run.rescan = false;
      }
      processed = store.processedIds(inbox, "peer");
    } catch (error) {
      this.#unreadable(run, inbox, error);
      return;
    }
    run.problem = undefined;
    for (let head = run.pending[0]; head; head = run.pending[0]) {
      const record = head.record;
      if (run.guard.disposed) return;
      // An earlier record still waiting for its receipt holds every later one back (order).
      if (run.inflight.has(record.id)) return;
      if (!processed) {
        // The head is checked again just before it is sent: another path may have processed it.
        try {
          processed = store.processedIds(inbox, "peer");
        } catch (error) {
          this.#unreadable(run, inbox, error);
          return;
        }
      }
      if (run.unmarked.has(record.id) || processed.has(record.id)) {
        run.pending.shift();
        continue;
      }
      if (record.toSessionId !== identity.sessionId) {
        run.pending.shift();
        logger.warn("peers: dropped a message addressed to another session", {
          id: record.id,
          to: inlineText(record.toSessionId),
        });
        void this.#mark(run, inbox, record.id);
        continue;
      }
      processed = undefined;
      const notice = formatPeerNotice(record, peerMessage.delivery.wake);
      const id = record.id;
      run.inflight.add(id);
      let delivered = false;
      try {
        notifier.deliver(
          notice,
          () => {
            if (!run.inflight.delete(id) || run.guard.disposed) return;
            delivered = true;
            run.attempts.delete(id);
            void this.#mark(run, inbox, id);
            // A receipt that arrives after deliver returned sends the records queued behind it.
            this.#drain(run);
          },
          (error) => {
            if (!run.inflight.delete(id) || run.guard.disposed) return;
            this.#deliveryFailed(run, record, error);
          },
        );
      } catch (error) {
        run.inflight.delete(id);
        this.#deliveryFailed(run, record, error);
        return;
      }
      // Not yet in the session (receipt pending) or already failed: later records wait for it.
      if (!delivered) return;
    }
  }

  /** Counts one failed attempt; schedules the bounded retry, or alerts once when they are spent. */
  #deliveryFailed(run: Run, record: PeerMessageRecord, error: unknown): void {
    const { notifier, logger, settings } = this.#d;
    const attempts = (run.attempts.get(record.id) ?? 0) + 1;
    run.attempts.set(record.id, attempts);
    logger.warn("peers: notifier rejected a peer message", {
      id: record.id,
      attempts,
      error: errorText(error),
    });
    const { deliveryMaxAttempts, deliveryRetryMs } = settings.mailbox;
    if (attempts < deliveryMaxAttempts) this.#scheduleRetry(run, deliveryRetryMs);
    else if (attempts === deliveryMaxAttempts)
      notifier.alert(
        inlineText(
          `pelegate could not deliver a message from peer "${record.fromName}" after ${attempts} tries: ${errorText(error)} It stays in the inbox and is tried again on the next inbox change or when pi restarts.`,
        ),
        "error",
      );
  }

  /**
   * The id is in `unmarked` while the save is pending, so a drain that runs meanwhile does not
   * send the record again. Never rejects: a failed save is logged and retried on the timer.
   */
  async #mark(run: Run, inbox: MailboxId, id: string): Promise<void> {
    if (run.marking.has(id)) return;
    run.marking.add(id);
    run.unmarked.add(id);
    const save = run.saveChain.then(() => this.#save(run, inbox, id));
    run.saveChain = save;
    await save;
  }

  async #save(run: Run, inbox: MailboxId, id: string): Promise<void> {
    try {
      await this.#d.store.markProcessed(inbox, "peer", id);
      run.unmarked.delete(id);
    } catch (error) {
      // The id stays in `unmarked`, so the retry re-marks it. A throwing logger or timer must not
      // reject this save: that would end the chain for every later id and leak a rejection.
      try {
        this.#d.logger.error("peers: could not save the processed mark", {
          id,
          error: errorText(error),
        });
      } catch {}
      try {
        this.#scheduleRetry(run, this.#d.settings.mailbox.deliveryRetryMs);
      } catch {}
    } finally {
      run.marking.delete(id);
    }
  }

  #scheduleRetry(run: Run, delayMs: number): void {
    if (run.retry) return;
    run.retry = run.guard.setTimeout(() => {
      run.retry = undefined;
      this.#drain(run);
    }, delayMs);
  }

  /** The inbox could not be read: reports it once and makes the next drain list again. */
  /** The error may quote the file, which another session wrote. */
  #unreadable(run: Run, inbox: MailboxId, error: unknown): void {
    run.rescan = true;
    this.#problem(
      run,
      inlineText(
        `pelegate cannot read this session's peer inbox ${inbox}: ${withoutAgentAdvice(errorText(error))} Delete the file it names; delivery resumes on the next inbox change.`,
      ),
    );
  }

  #problem(run: Run, message: string): void {
    if (run.problem === message) return;
    run.problem = message;
    this.#d.logger.error("peers: unreadable inbox", { message });
    this.#d.notifier.alert(message, "error");
  }

  // -- helpers -------------------------------------------------------------------------------

  /** Why peers cannot work in this session, or undefined when they can. */
  #unavailable(): Failure | undefined {
    const { settings, identity } = this.#d;
    if (!settings.peers.enabled)
      return fail(
        "peers_unavailable",
        "Peers are turned off by the peers.enabled setting.",
        "Ask the user to set pelegate.peers.enabled to true in settings and run /reload.",
      );
    if (identity.role === "child")
      return fail(
        "peers_unavailable",
        "Peers are for top-level sessions; this session is a delegated agent.",
        "Use notify_owner or await_owner to reach your owner instead.",
      );
    if (identity.terminalId === undefined)
      return fail(
        "peers_unavailable",
        "This session is not running inside a herdr-core terminal (no trusted HC_TERMINAL_ID), so it cannot list or message peers.",
        "Ask the user to start pi inside an hc terminal to use peers; delegation still works without it.",
      );
    return undefined;
  }

  async #livePeers(
    signal: AbortSignal | undefined,
  ): Promise<Outcome<{ all: PeerInfo[]; others: PeerInfo[]; disconnected: HcMachine[] }>> {
    let listed: HcListResult;
    try {
      listed = await this.#d.hc.list({}, signal);
    } catch (error) {
      return hcFailure("terminal.list", error);
    }
    const { identity } = this.#d;
    const found = listed.terminals.flatMap((t) => {
      const info = peerInfo(t);
      return info ? [info] : [];
    });
    // Direct addresses win over the same session seen through a machine, then the first machine.
    const seen = new Set(found.flatMap((p) => (p.machine === undefined ? [p.sessionId] : [])));
    const all = found.filter(
      (p) => p.machine === undefined || (!seen.has(p.sessionId) && seen.add(p.sessionId)),
    );
    const others = all.filter(
      (p) => p.sessionId !== identity.sessionId && p.terminalId !== identity.terminalId,
    );
    const disconnected = (listed.machines ?? [])
      .filter((m) => m.state !== "connected")
      .map(({ name, state }) => ({ name: inlineText(name), state }));
    return ok({ all, others, disconnected });
  }

  #name(): string {
    const { identity, sessionName } = this.#d;
    const clean = (value: string | undefined) => (value ?? "").replace(CONTROL, " ").trim();
    const named = clean(sessionName?.());
    if (named !== "") return named;
    const segment = clean(
      identity.cwd
        .split(/[\\/]/)
        .filter((part) => part !== "")
        .pop(),
    );
    return segment !== "" ? segment : identity.sessionId;
  }
}

/** The failure for a rejected hc call; anything but an hc error is rethrown. */
function hcFailure(method: HcMethodName, error: unknown): Failure {
  if (!isHcError(error)) throw error;
  if (error.kind === "aborted")
    return fail("aborted", "Listing peers was cancelled.", "Call the tool again if needed.");
  const hint = error.hint ? ` (hc hint: ${error.hint})` : "";
  const message = `hc ${method} failed (${error.kind}): ${error.message}${hint}`;
  return isHcUnreachableKind(error.kind)
    ? fail(
        "hc_unavailable",
        message,
        "Start the core with `hc server start` (or fix hc.socketPath), then retry.",
      )
    : fail(
        "io",
        message,
        "Check the core with `hc server status`, then retry; if it persists, restart the core.",
      );
}

/**
 * A live terminal's peer identity, or undefined when it does not carry `pelegate.peer`. The values are
 * chosen by the other session (or its core) and every reader, the CLI included, prints them in a
 * line of its own, so they are made inline here, once.
 */
export function peerInfo(terminal: HcTerminal): PeerInfo | undefined {
  if (terminal.state !== "live") return undefined;
  const sessionId = terminal.labels[LABEL_PEER];
  if (!sessionId) return undefined;
  const terminalId = inlineText(terminal.address);
  const slash = terminalId.lastIndexOf("/");
  return {
    sessionId: inlineText(sessionId),
    name: inlineText(terminal.labels[LABEL_PEER_NAME] || sessionId),
    cwd: inlineText(terminal.labels[LABEL_PEER_CWD] || terminal.cwd),
    terminalId,
    ...(slash === -1 ? {} : { machine: terminalId.slice(0, slash) }),
  };
}

/**
 * Exact session id first, then exact name, as listed or as the peer wrote it; several peers with the
 * name is ambiguous. A peer of a `disconnected` machine is not in `peers`, so an unknown target may
 * be running there.
 */
export function resolvePeer(
  peers: readonly PeerInfo[],
  target: string,
  disconnected: readonly HcMachine[],
): Outcome<PeerInfo> {
  const byId = peers.find((p) => p.sessionId === target);
  if (byId) return ok(byId);
  const name = inlineText(target);
  const byName = peers.filter((p) => p.name === name);
  if (byName.length === 1) return ok(byName[0]!);
  if (byName.length > 1)
    return fail(
      "invalid_request",
      `${byName.length} live peers are named "${name}": ${byName
        .map(
          (p) =>
            `session ${p.sessionId} in ${p.cwd} (terminal ${p.terminalId}${p.machine === undefined ? "" : `, on machine "${p.machine}", cannot be messaged`})`,
        )
        .join("; ")}.`,
      "Call message_peer again with the session id of the peer you mean.",
      { candidates: byName.map((p) => p.sessionId) },
    );
  if (disconnected.length > 0)
    return fail(
      "not_found",
      `No listed peer has session id or name "${target}". It may be running on a machine that is not connected, whose peers are not listed: ${disconnected.map((m) => `"${m.name}" (${m.state})`).join(", ")}.`,
      "Call list_peers again and use an exact session id or name from it; a peer that ended or runs on another machine cannot be messaged.",
    );
  return fail(
    "not_found",
    `No live peer has session id or name "${target}"${peers.length === 0 ? "; no other peer sessions are running" : ""}.`,
    "Call list_peers again and use an exact session id or name from it; a peer that ended cannot be messaged.",
  );
}

/**
 * The notice delivered for one peer message, wrapped in the `peer:<name>` envelope (R14). `from` and
 * `details` are printed beside the envelope by `pelegate watch`, so their values are inline.
 */
export function formatPeerNotice(record: PeerMessageRecord, wake: boolean): OwnerNotice {
  const body = [
    `Message from peer session "${record.fromName}" (session ${record.fromSessionId}, cwd ${record.fromCwd}). Peers are independent sessions, not your owner or your agents.`,
    `To answer, call message_peer with peer "${record.fromSessionId}" only if a reply is needed; do not send acknowledgements.`,
    "",
    record.text,
  ].join("\n");
  return {
    kind: "peerMessage",
    from: inlineText(record.fromName),
    wake,
    content: envelope({
      from: { role: "peer", name: record.fromName },
      kind: "peerMessage",
      body,
    }),
    details: {
      recordId: record.id,
      peerSessionId: inlineText(record.fromSessionId),
      peerName: inlineText(record.fromName),
      peerCwd: inlineText(record.fromCwd),
    },
  };
}
