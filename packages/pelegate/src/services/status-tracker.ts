// Merges hc events with this owner's mailboxes into AgentStatus and the AgentView read model, and
// raises owner attention (design section 3 "Status sources", amendments R5, R9, R10, R17, FM-22).
//
// Decisions:
// - The mailbox is authoritative for the assignment; hc for the process. Completion is never
//   derived from hc status (FM-25/26): a child that never reports OSC 7501 still works, and an
//   `idle` report before the request is acknowledged is ignored by core's presentation rules.
// - Liveness is `unknown` whenever hc cannot be read or reports another core than the one the
//   agent was launched under (R17); nothing here kills, removes or marks exited across cores.
// - An agent whose terminal hc reports finished or removed is settled through `settleDeadAgent`
//   (synthetic `exited` result, state `exited`), except while its launch is still inside
//   the startup wait and its rollback (see `#launching`): the launching call owns that rollback.
// - Attention reminders live in memory, so after a /reload an unresolved condition is announced
//   again (TODO(#41) below).
// - Only this owner's own children are tracked (R13): notices, close on result, `status`, `all`
//   and list_agents see them alone. Deeper descendants are a display and usage set: found by the
//   reap walk (`walkSubtree`: the ownerSessionId chain plus `pelegate.owner` labels, never hc
//   `parent`), shown nested under their parent in the widget, and never acted on here; their own
//   owner tracks them. hc is subscribed by `pelegate.scope`, so descendants' terminals arrive with
//   the same latency as our own; terminals of other owners only feed the descendant rows.
// - Usage: each row carries its tree usage (its own plus every descendant's, settled and hidden
//   ones included) and the snapshot the usage of everything below this session, from one scope
//   scan (core/usage.ts). A hidden row's descendants that are still shown attach to its nearest
//   shown ancestor, or become top-level rows.
// - Freshness: hc events apply at once; a mailbox change re-reads the mailboxes after
//   `ui.statusReloadCoalesceMs`, so a burst of writes costs one read. A change that names its
//   mailbox re-reads only that agent (#211, see `#load`); an anonymous change and a reconcile scan
//   read them all. A reload that finds nothing changed redraws nothing. An hc terminal of a run
//   with no row yet also triggers a read, of the mailbox its labels name (#366), for a first launch
//   whose state no notice has named yet. An hc snapshot asks for a coalesced full read that the
//   relist's own, normally sooner, stands in for: a full read covers every change noted before it,
//   so it drops the pending coalesced read (#366). A finished row that lingers is hidden by a timer
//   at its linger end. The periodic scan
//   (`health.staleScanMs`) runs the health checks over the current views and lists nothing, unless
//   the last listing failed or none came for `journal.reconcileMs` plus `health.staleScanMs` (#365,
//   see `#scan`). With no agent shown, neither timer exists. The owner watcher's processed
//   marks do not wait for any of these: it calls `noteMailboxChange` after saving one (#141),
//   through the same coalesced read, so a row settling on that mark is not left to its notice.
// - The scope index (#211): the tracker keeps every mailbox of the scope (any owner) with the state
//   its last read found (`#index`). Only a full read replaces the index from a listing of the
//   scope: start, a reconcile scan (whose fresh listing is taken as the full read, #365, see
//   `#onReconcile`), an anonymous change (an hc snapshot, or a new terminal with no label), a
//   relist, a reconcile pass that settled a dead agent (once at its end, and only when a settlement
//   may have changed a mailbox, #364; see `#reconcile`), and the periodic scan's backstop. All but
//   the reconcile scan list the scope themselves (`store.scan`, cached). A targeted reload lists
//   nothing: it reads the state of each named mailbox from the state cache, and adds, updates or
//   drops that entry (dropped only when the state is gone or of another scope), plus the state of
//   each agent whose view waits on a write that leaves its state alone (the rule of `#load`).
//   Descendants, the `waiting` set and the usage index are rebuilt from the index on every read,
//   targeted or full. So a state write is seen at once when its mailbox is named, and otherwise at
//   the next full read: a write whose notice was lost waits for the reconcile scan, the backstop,
//   within `journal.reconcileMs`. A state read that throws makes that reload a full read, so a
//   failure is never taken for a removal and the scan's failure handling applies. While the last
//   scan failed, every reload is a full read, so the scan is retried on the next change. On NFS a
//   cached state a named reload read can be up to `mailbox.stateCacheMaxMs` behind another host's
//   write; the next reconcile scan reads it fresh, and a later named read of the same run that is
//   older than what the index holds does not replace it (see `#readNamed`). The tracker's own
//   cached full reads (`#readScope`) have no such guard, so they can step a view back until the
//   next reconcile scan.
// - Mailbox changes come from the change journal (#280, docs/design-mailbox-journal.md section
//   13, slice 7): the tracker hears the process's journal follower. Each mailbox a batch names goes
//   to `noteMailboxChange` (through `MailboxStore.mailboxNamed`), unless its notices all carry
//   another scope's digest (#343, `shared/journal-scope.ts`), so a reload reads only the states the
//   batch named and the records of the own children among them (plus those #211's rule re-reads);
//   descendants below them keep their own rule in `#loadDescendants`, which ignores names but sees
//   a named descendant's new state through the index. Reconcile reasons and lost notices are left
//   to the reconcile scan (journal-reconcile.ts): the scheduler hears the same batches, scans after
//   every batch with reasons, and hands the scan to this tracker as its full read, since a missed
//   record with no state write is found only by a full read. A batch of a journal not followed
//   (`active` false) names nothing, so it reads nothing; the scheduler's interval and recovery
//   scans cover that time, as they bound the owner watcher's delivery.
// - hc events carry a sequence number. An event at or below the last snapshot's, or at or below
//   the last event applied for its terminal, is already reflected and is dropped: replayed after a
//   reconnect, a stale `finished` would otherwise settle a live agent.

import { ranOnClaude } from "./shared/claude-child.ts";
import type { HcFacts } from "../core/agent-state.ts";
import { closableOnSettle, hidesFinished, mergeStatus, toViewRow } from "../core/agent-state.ts";
import { indexUsage, type UsageIndex } from "../core/usage.ts";
import {
  type AttentionReminder,
  assessHealth,
  attentionDue,
  deferReminder,
  type HealthInput,
  nextAttentionInterval,
  recordAttention,
} from "../core/health.ts";
import type { HcBackend, HcEvent, HcStreamItem, HcTerminal, TerminalId } from "../ports/hc.ts";
import type { JournalBatch, JournalFollower } from "../ports/journal-follower.ts";
import type { ReconcileScan, ReconcileScheduler } from "../ports/journal-reconcile.ts";
import type { AgentLifecycle, AgentState, UsageTotals } from "../ports/records.ts";
import type { Notifier, TimerHandle } from "../ports/runtime.ts";
import type {
  MailboxEntry,
  MailboxId,
  SettleClaimHeld,
  MailboxStore,
  SessionReader,
} from "../ports/store.ts";
import type {
  AgentStatus,
  AgentViewRow,
  AgentViewSnapshot,
  DeferAttentionResult,
  LocalActivity,
  Outcome,
  StatusTracker,
  StopResult,
} from "../ports/services.ts";
import type { Unsubscribe } from "../ports/runtime.ts";
import { isAbortError } from "./shared/abort.ts";
import { fail, ok } from "./shared/outcome.ts";
import type { CommonDeps } from "./shared/deps.ts";
import { isHcError } from "./shared/hc-errors.ts";
import { LABEL_LABEL, LABEL_OWNER, LABEL_RUN, LABEL_SCOPE } from "./shared/hc-labels.ts";
import { mayConcernScope } from "./shared/journal-scope.ts";
import { LifecycleGuard } from "./shared/lifecycle-guard.ts";
import { targetOf, walkSubtree, type ScopeWorld } from "./shared/reap.ts";
import { isFenced } from "./shared/stop-fence.ts";
import { traced } from "./shared/trace.ts";
import { tailBytes } from "./screen-excerpt.ts";
import {
  blockedNotice,
  healthNotice,
  holderLossNotice,
  type ResumableAgent,
  spendNotice,
} from "./status-attention.ts";
import {
  type DeadFacts,
  describeHeldClaim,
  settleChanged,
  settleDeadAgent,
} from "./status-exit.ts";
import { type MailboxView, readMailboxView } from "./status-facts.ts";
import { MailboxRecordCache } from "./status-records.ts";

/** hc finish reasons that mean the holder (or the whole core) went away, not the program. */
const HOLDER_LOSS_REASONS: readonly string[] = [
  "holder_lost",
  "server_stop",
  "host_shutdown",
  "stopped_by_restart",
];

const STARTING_LIFECYCLES: readonly string[] = ["starting", "accepted"];

/** Lifecycles of an assignment still in progress (a grandchild's keeps its parent waiting). */
const UNSETTLED: readonly AgentLifecycle[] = ["starting", "accepted", "running", "awaiting-owner"];

const MS_PER_MINUTE = 60_000; // pelegate-protocol: unit conversion for defer_agent's minutes

/**
 * What the root must pass: CommonDeps plus
 * - `hc`: the shared HcBackend (the tracker opens its own subscriptions on it);
 * - `store`: the owner's MailboxStore;
 * - `sessions`: to confirm a session file exists before a notice offers `resume_agent`;
 * - `notifier`: the coalescing Notifier (attention notices and R17 alerts).
 */
export interface StatusTrackerDeps extends CommonDeps {
  hc: HcBackend;
  store: MailboxStore;
  sessions: SessionReader;
  notifier: Notifier;
  /**
   * Close on result (`delegation.closeOnResult`): stops a finished child's terminal and its
   * live descendants (Delegation.closeAfterResult). Absent: nothing is ever closed here.
   */
  closeFinished?: (
    label: string,
    runId: string,
    signal: AbortSignal,
  ) => Promise<Outcome<StopResult>>;
  /**
   * pi's own idleness (`ctx.isIdle()`), for the header when this session's terminal reports no
   * OSC 7501 status (a pi started by hand). Undefined when pi cannot say.
   */
  localIdle?: () => boolean | undefined;
  /**
   * The change journal as the source of mailbox changes (#280): the process's follower names
   * changed mailboxes, and the session's reconcile scheduler (#278) scans when the journal may have
   * missed one. Each scan is the tracker's full read (#365), and the tracker leaves reconcile
   * reasons to it, so the scheduler must hear the same follower, and the root must start it, after
   * the tracker (a scheduler with no subscriber skips its scans). Without its scans, a change no
   * notice names waits for the periodic scan's backstop (see `#scan`). The tracker never polls the
   * follower; the owner watcher does, so pass the same `journal` to both.
   */
  journal: { follower: JournalFollower; reconcile: ReconcileScheduler };
}

interface Agent {
  status: AgentStatus;
  row: AgentViewRow;
}

export class StatusTrackerService implements StatusTracker {
  readonly #d: StatusTrackerDeps;
  #guard: LifecycleGuard | undefined;
  #views = new Map<string, MailboxView>();
  /** The `contentSignatures` entry each finished agent's view in `#views` was read at. */
  readonly #viewSignatures = new Map<string, string>();
  /** The parsed records of each unfinished agent's mailbox, by label (rule: status-records.ts). */
  readonly #recordCaches = new Map<string, MailboxRecordCache>();
  #agents = new Map<string, Agent>();
  #terms = new Map<TerminalId, HcTerminal>();
  /** Deeper descendants (display and usage only), by label; see the header. */
  #descViews = new Map<string, MailboxView>();
  #descendants = new Map<string, Agent>();
  /** Terminals of this scope that this owner did not start. */
  #scopeTerms = new Map<TerminalId, HcTerminal>();
  /**
   * Every mailbox of the scope (any owner) with the state its last read found: replaced by each
   * full read, and updated entry by entry by a targeted reload (see the header, #211).
   */
  #index = new Map<MailboxId, AgentState>();
  /** Tree usage of every mailbox of the scope, indexed once per read. */
  #usage: UsageIndex = indexUsage([]);
  /** Runs of the descendants shown here; hc events of other runs in the scope are ignored. */
  #descRuns = new Set<string>();
  /** Pi sessions of this subtree: a new terminal owned by one of them is a new descendant. */
  #subtreeSessions = new Set<string>();
  #own: HcTerminal | undefined;
  #goneRuns = new Set<string>();
  /** An authoritative terminal list has arrived since start. */
  #listed = false;
  /** The last list was a subscribe snapshot, which may omit terminals; the relist replaces it. */
  #partial = false;
  /** Last logged read failure per `kind:label`, so a mailbox that stays unreadable warns once. */
  #unreadable = new Map<string, string>();
  /** The cause of the mailbox scan failure being logged, so a failure that persists logs once. */
  #scanFailure: string | undefined;
  /**
   * When the scope was last listed successfully, by this tracker or by a reconcile scan it adopted
   * (#365): the periodic scan lists the scope itself only once this is overdue (see `#scan`).
   */
  #fullReadAt: number | undefined;
  /** The cause of the notifier rejection being logged, likewise. */
  #rejection: string | undefined;
  #unavailable = false;
  #stale = false;
  #coreId: string | undefined;
  #refreshedAt: number | undefined;
  #runStartedAt: number | undefined;
  readonly #coreAlerted = new Set<string>();
  readonly #lastProgress = new Map<string, number>();
  readonly #blockedSince = new Map<string, number>();
  readonly #reminders = new Map<string, AttentionReminder>();
  readonly #interrupted = new Set<string>();
  readonly #turnBaseline = new Map<string, number>();
  readonly #settling = new Set<string>();
  /** Runs whose settle failure is logged: its text can change at every try (a temporary name). */
  readonly #settleFailed = new Set<string>();
  /** Runs whose owner has been told that the settle does not get through. */
  readonly #settleAlerted = new Set<string>();
  /** Runs whose settle claim is held, by whom and since when. */
  readonly #settleHeld = new Map<string, { pid: number | undefined; since: number }>();
  readonly #lossBatch = new Map<string, { agent: ResumableAgent; reason: string }>();
  #lossTimer: { cancel(): void } | undefined;
  #scanning = false;
  readonly #listeners = new Set<() => void>();
  /** Close on result: pending timers by run id, and the finished states already tried. */
  readonly #closeTimers = new Map<string, { cancel(): void }>();
  readonly #closeTried = new Set<string>();
  /** When a finished run was first seen holding tasks (by run id, so a summary change keeps it). */
  readonly #holdSince = new Map<string, number>();
  readonly #heldRuns = new Set<string>();
  readonly #holdTimers = new Map<string, { cancel(): void }>();
  /** Closes in flight; `stop` waits for them, so none writes after it returns. */
  readonly #closing = new Set<Promise<void>>();
  #reloadTimer: TimerHandle | undefined;
  /** What the last `#load` read, to tell a reload that found nothing new. */
  #loadKey: string | undefined;
  /**
   * The mailboxes a writer named since the last read (`noteMailboxChange`); re-read even if their
   * state is unchanged.
   */
  readonly #changed = new Set<MailboxId>();
  /** An unnamed change (an hc snapshot, a terminal with no label) arrived since the last full read: read everything. */
  #anonymous = false;
  /**
   * A reconcile scan replaced the index since the last coalesced read (#365): the next one passes
   * over every agent of the index (the full read's rules) without listing the scope.
   */
  #indexPass = false;
  /** This scope's digest as notices carry it (#343), computed once per start. */
  #scopeDigest = "";
  #lingerTimer: { at: number; handle: TimerHandle } | undefined;
  /** Seq of the last hc snapshot; events at or below it are already in it. */
  #snapshotSeq: number | undefined;
  /** Seq of the last event applied, by terminal. */
  readonly #termSeq = new Map<TerminalId, number>();

  constructor(deps: StatusTrackerDeps) {
    this.#d = deps;
  }

  // -- Lifecycle ------------------------------------------------------------------------------

  async start(signal?: AbortSignal): Promise<void> {
    if (this.#guard !== undefined && !this.#guard.disposed) return;
    if (signal?.aborted) return;
    const { clock, logger, identity, hc, settings } = this.#d;
    const guard = new LifecycleGuard("status-tracker", clock, logger);
    this.#guard = guard;
    this.#runStartedAt = clock.now();
    this.#terms = new Map();
    this.#scopeTerms = new Map();
    this.#own = undefined;
    this.#goneRuns.clear();
    this.#unreadable.clear();
    this.#scanFailure = undefined;
    this.#fullReadAt = undefined;
    this.#rejection = undefined;
    this.#listed = false;
    this.#partial = false;
    this.#unavailable = false;
    // Nothing learned in an earlier run carries over: a stale core id would let a settle through.
    this.#coreId = undefined;
    this.#coreAlerted.clear();
    this.#reminders.clear();
    this.#interrupted.clear();
    this.#turnBaseline.clear();
    this.#lastProgress.clear();
    this.#blockedSince.clear();
    this.#settling.clear();
    this.#settleFailed.clear();
    this.#settleAlerted.clear();
    this.#settleHeld.clear();
    this.#scanning = false;
    this.#loadKey = undefined;
    this.#changed.clear();
    this.#anonymous = false;
    this.#indexPass = false;
    this.#index = new Map();
    this.#viewSignatures.clear();
    this.#recordCaches.clear();
    this.#snapshotSeq = undefined;
    this.#termSeq.clear();
    this.#load();
    this.#project();
    const { journal } = this.#d;
    this.#scopeDigest = journal.follower.scopeDigest(identity.scopeId);
    guard.own(
      journal.follower.subscribe(guard.callback((batch: JournalBatch) => this.#onBatch(batch))),
    );
    guard.own(
      journal.reconcile.subscribe(guard.callback((scan: ReconcileScan) => this.#onReconcile(scan))),
    );
    const subscription = hc.subscribe(
      { labels: { [LABEL_SCOPE]: identity.scopeId } },
      guard.callback((item: HcStreamItem) => this.#onItem(item)),
    );
    guard.own(() => subscription.close());
    if (identity.terminalId !== undefined) {
      const own = hc.subscribe(
        { terminal: identity.terminalId },
        guard.callback((item: HcStreamItem) => this.#onOwnItem(item)),
      );
      guard.own(() => own.close());
    }
    guard.setInterval(() => this.#scan(), settings.health.staleScanMs);
    try {
      await this.#checkCore(guard.signal);
    } catch (error) {
      if (!isAbortError(error)) this.#markUnavailable(error);
    }
    if (!guard.disposed) guard.callback(() => this.#scan())();
  }

  async stop(): Promise<void> {
    const guard = this.#guard;
    if (guard === undefined) return;
    guard.dispose();
    // Disposing aborts their signal; what is left is the close's own cleanup (it unfences).
    await Promise.allSettled(this.#closing);
    for (const timer of this.#closeTimers.values()) timer.cancel();
    this.#closeTimers.clear();
    this.#closeTried.clear();
    for (const timer of this.#holdTimers.values()) timer.cancel();
    this.#holdTimers.clear();
    this.#holdSince.clear();
    this.#lossTimer = undefined;
    this.#lossBatch.clear();
    this.#listeners.clear();
    this.#reloadTimer = undefined;
    this.#lingerTimer = undefined;
  }

  // -- AgentView ------------------------------------------------------------------------------

  snapshot(): AgentViewSnapshot {
    const now = this.#d.clock.now();
    const all = [...this.#agents.values()];
    const hides = (a: Agent) => hidesFinished(a.status, now, this.#d.settings.ui);
    const shown = all.filter((a) => !hides(a));
    const deeper = [...this.#descendants.values()].filter((a) => !hides(a));
    const agents = attachToShown(
      [...shown, ...deeper],
      [...this.#agents.values(), ...this.#descendants.values()],
    ).sort(
      (a, b) =>
        (a.startedAt ?? Number.MAX_SAFE_INTEGER) - (b.startedAt ?? Number.MAX_SAFE_INTEGER) ||
        a.label.localeCompare(b.label),
    );
    return {
      agents,
      // The owner has no ancestry: an empty breadcrumb shows the activity marker alone, not "?".
      breadcrumb: [],
      ...(all.length > shown.length ? { hiddenFinished: all.length - shown.length } : {}),
      stale: this.#stale,
      unavailable: this.#unavailable,
      ...(this.#runStartedAt !== undefined ? { runStartedAt: this.#runStartedAt } : {}),
      ...(this.#refreshedAt !== undefined ? { refreshedAt: this.#refreshedAt } : {}),
      ...withUsage(this.#usage.below(this.#d.identity.sessionId)),
    };
  }

  /**
   * This session's own activity: its own terminal's OSC 7501 status when it runs inside hc and
   * reports one, else pi's own idleness (`localIdle`), else unknown.
   */
  localActivity(): LocalActivity {
    const state = this.#own?.status?.state;
    if (state === "working") return "working";
    if (state === "blocked") return "blocked";
    if (state === "idle" || state === "done" || state === "error") return "idle";
    const idle = this.#d.localIdle?.();
    if (idle === true) return "idle";
    if (idle === false) return "working";
    return "unknown";
  }

  /** pi started or ended a turn: redraw, since `localActivity` may have changed. */
  localActivityChanged(): void {
    this.#emit();
  }

  onChange(listener: () => void): Unsubscribe {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  // -- StatusTracker --------------------------------------------------------------------------

  status(label: string): AgentStatus | undefined {
    return this.#agents.get(label)?.status;
  }

  all(): AgentStatus[] {
    return [...this.#agents.values()].map((a) => a.status);
  }

  async refresh(signal?: AbortSignal): Promise<void> {
    await traced(this.#d, "status", "refresh", async () => {
      await this.#relist(signal);
    });
  }

  deferAttention(label: string, minutes: number): Outcome<DeferAttentionResult> {
    const agent = this.#agents.get(label);
    if (agent === undefined)
      return fail(
        "not_found",
        `No live agent "${label}" to defer.`,
        "Use list_agents to see the agents you own, and defer only a live one.",
      );
    const now = this.#d.clock.now();
    const deferMs = minutes * MS_PER_MINUTE;
    const target = now + deferMs;
    let deferred = 0;
    for (const [key, reminder] of this.#reminders) {
      if (!key.startsWith(`${agent.status.runId}:`)) continue;
      // A reminder already due later, or at Infinity (its last alert), is not moved earlier.
      if (reminder.nextAt >= target) continue;
      this.#reminders.set(key, deferReminder(reminder, now, deferMs));
      deferred++;
    }
    return ok({ label, minutes, deferred, nextReminderAt: target });
  }

  // -- hc input -------------------------------------------------------------------------------

  #onItem(item: HcStreamItem): void {
    switch (item.kind) {
      case "snapshot":
        // Replaced, not raised: a reconnect to a restarted core may number from lower.
        this.#snapshotSeq = item.seq;
        this.#termSeq.clear();
        this.#setTerms(item.terminals);
        this.#listed = true;
        this.#partial = true;
        this.#unavailable = false;
        this.#project();
        // Asks for a full read, but coalesced (#366): the relist below makes one anyway, which stands
        // in for this one (see `#load`). This one runs only when the relist is slow or fails, so the
        // view never waits on hc for longer than `ui.statusReloadCoalesceMs`.
        this.#onStoreChange();
        // The subscribe snapshot may omit finished terminals, and `missed` means events were
        // lost: ask for the authoritative list (all: true) and re-check the core after a reconnect.
        void this.#guarded(() => this.#relist(this.#guard?.signal));
        return;
      case "disconnected":
        this.#markUnavailable(item.error);
        return;
      case "event":
        this.#applyEvent(item.event);
        return;
    }
  }

  #onOwnItem(item: HcStreamItem): void {
    if (item.kind === "snapshot") {
      this.#own = item.terminals[0];
    } else if (item.kind === "event" && item.event.type === "status" && this.#own !== undefined) {
      this.#own = { ...this.#own, status: item.event.data.status };
    } else return;
    this.#emit();
  }

  #applyEvent(event: HcEvent): void {
    if (!this.#fresh(event)) return;
    const now = this.#d.clock.now();
    const other = this.#scopeTerms.get(event.terminal);
    if (other !== undefined) {
      this.#applyScopeEvent(other, event, now);
      return;
    }
    const term = this.#terms.get(event.terminal);
    if (term === undefined) {
      // Created, or an event for a terminal the snapshot did not carry: fetch it.
      void this.#guarded(() => this.#fetch(event.terminal));
      return;
    }
    const run = term.labels[LABEL_RUN];
    switch (event.type) {
      case "status": {
        const status = event.data.status;
        this.#terms.set(term.address, { ...term, status, status_ms: now });
        if (run !== undefined && status?.state === "working") this.#lastProgress.set(run, now);
        break;
      }
      case "turn":
        this.#terms.set(term.address, { ...term, turn: event.data.turn });
        if (run !== undefined) this.#lastProgress.set(run, now);
        break;
      case "finished": {
        const finished: HcTerminal = {
          ...term,
          state: "finished",
          reason: event.data.reason ?? null,
          exit_code: event.data.exit_code ?? null,
          signal: event.data.signal ?? null,
          finished_ms: now,
        };
        this.#terms.set(term.address, finished);
        this.#project();
        if (run !== undefined) void this.#guarded(() => this.#reconcile(new Set([run])));
        return;
      }
      case "removed":
        this.#terms.delete(term.address);
        if (run !== undefined) {
          this.#goneRuns.add(run);
          this.#project();
          void this.#guarded(() => this.#reconcile(new Set([run])));
        }
        return;
      case "labels":
        if (event.data.labels !== undefined)
          this.#terms.set(term.address, { ...term, labels: event.data.labels });
        break;
      default:
        // created, restarted, lost, keep, title, size, foreground: re-read the record.
        void this.#guarded(() => this.#fetch(event.terminal));
        return;
    }
    this.#project();
  }

  /**
   * An event for a terminal of another owner in this scope: it only updates the descendant rows,
   * so nothing here settles, notifies or closes.
   */
  #applyScopeEvent(term: HcTerminal, event: HcEvent, now: number): void {
    // Outside this subtree (a peer's or an ancestor's terminal): keep the record, draw nothing.
    const relevant = this.#descRuns.has(term.labels[LABEL_RUN] ?? "");
    switch (event.type) {
      case "status":
        this.#scopeTerms.set(term.address, { ...term, status: event.data.status, status_ms: now });
        break;
      case "turn":
        this.#scopeTerms.set(term.address, { ...term, turn: event.data.turn });
        break;
      case "finished":
        this.#scopeTerms.set(term.address, { ...term, state: "finished", finished_ms: now });
        break;
      case "removed":
        this.#scopeTerms.delete(term.address);
        break;
      case "labels":
        if (event.data.labels !== undefined)
          this.#scopeTerms.set(term.address, { ...term, labels: event.data.labels });
        break;
      default:
        if (relevant) void this.#guarded(() => this.#fetch(event.terminal));
        return;
    }
    if (relevant) this.#project();
  }

  /** Splits a terminal list of the scope into this owner's terminals and everyone else's. */
  #setTerms(terminals: readonly HcTerminal[]): void {
    const mine = this.#d.identity.sessionId;
    this.#terms = new Map(
      terminals.filter((t) => t.labels[LABEL_OWNER] === mine).map((t) => [t.address, t]),
    );
    this.#scopeTerms = new Map(
      terminals.filter((t) => t.labels[LABEL_OWNER] !== mine).map((t) => [t.address, t]),
    );
  }

  /** True for an event newer than the snapshot and the terminal's last applied event; records it. */
  #fresh(event: HcEvent): boolean {
    const floor = Math.max(
      this.#snapshotSeq ?? Number.NEGATIVE_INFINITY,
      this.#termSeq.get(event.terminal) ?? Number.NEGATIVE_INFINITY,
    );
    if (event.seq <= floor) {
      this.#d.logger.debug("dropped an hc event already reflected in the view", {
        terminal: event.terminal,
        type: event.type,
        seq: event.seq,
        floor,
      });
      return false;
    }
    this.#termSeq.set(event.terminal, event.seq);
    return true;
  }

  async #fetch(address: TerminalId): Promise<void> {
    const signal = this.#guard?.signal;
    const term = await this.#d.hc.get(address, signal);
    if (term === undefined) {
      this.#terms.delete(address);
      this.#scopeTerms.delete(address);
    } else if (term.labels[LABEL_OWNER] !== this.#d.identity.sessionId) {
      if (term.labels[LABEL_SCOPE] !== this.#d.identity.scopeId) return;
      this.#scopeTerms.set(address, term);
      const run = term.labels[LABEL_RUN] ?? "";
      if (this.#descRuns.has(run)) this.#project();
      // A new descendant's first terminal: its state is already on disk (launch writes it first).
      else if (this.#subtreeSessions.has(term.labels[LABEL_OWNER] ?? "")) this.#noteLaunch(term);
      return;
    } else if (term.labels[LABEL_OWNER] === this.#d.identity.sessionId) {
      this.#terms.set(address, term);
      this.#goneRuns.delete(term.labels[LABEL_RUN] ?? "");
      // Launch writes the agent state before it runs the terminal, so a terminal of a run with no
      // row yet is a launch whose state is already on disk. Read it now, before its notice is polled.
      const run = term.labels[LABEL_RUN];
      if (run !== undefined && ![...this.#views.values()].some((v) => v.state.runId === run))
        this.#noteLaunch(term);
    }
    this.#project();
    const run = term?.labels[LABEL_RUN];
    if (run !== undefined && term?.state === "finished") await this.#reconcile(new Set([run]));
  }

  /**
   * The first terminal of a run with no row yet (an own child's or a descendant's): asks for a read
   * of the one mailbox its labels name (#366), the one launch wrote the state to. Everything else a
   * new row needs (its parent, the waiting set, usage) is rebuilt from the index on every read. A
   * terminal with no label names nothing, so it asks for a full read.
   */
  #noteLaunch(term: HcTerminal): void {
    this.noteMailboxChange(this.#mailboxOf(term));
  }

  /** The mailbox a terminal of this scope names by its label; undefined when it carries none. */
  #mailboxOf(term: HcTerminal): MailboxId | undefined {
    const label = term.labels[LABEL_LABEL];
    return label ? this.#d.store.locate(this.#d.identity.scopeId, label) : undefined;
  }

  /** `terminal.list {all: true}` for this scope's terminals; replaces the cached sets. */
  async #relist(signal?: AbortSignal): Promise<void> {
    // The core is checked before every list: a list from another core must never settle anything.
    this.#coreId = undefined;
    await this.#checkCore(signal);
    if (this.#coreId === undefined) return;
    try {
      const listed = await this.#d.hc.list(
        { all: true, labels: { [LABEL_SCOPE]: this.#d.identity.scopeId } },
        signal,
      );
      this.#setTerms(listed.terminals);
      for (const t of listed.terminals) this.#goneRuns.delete(t.labels[LABEL_RUN] ?? "");
      this.#listed = true;
      this.#partial = false;
      this.#unavailable = false;
      this.#stale = false;
      this.#refreshedAt = this.#d.clock.now();
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      this.#markUnavailable(error);
      return;
    }
    this.#load();
    this.#project();
    await this.#reconcile();
  }

  /** Records hc's core id and re-projects: a core other than the launch core makes liveness unknown (R17). */
  async #checkCore(signal?: AbortSignal): Promise<void> {
    try {
      const status = await this.#d.hc.serverStatus(signal);
      this.#coreId = status.core.id;
      this.#unavailable = false;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      this.#markUnavailable(error);
      return;
    }
    this.#project();
  }

  #markUnavailable(error: unknown): void {
    this.#unavailable = true;
    this.#stale = true;
    this.#d.logger.warn("hc unreachable; agent liveness is unknown until it returns", {
      error: describe(error),
    });
    this.#project();
  }

  // -- mailbox input --------------------------------------------------------------------------

  /**
   * A mailbox changed: a journal batch named it, or the owner wrote a change this tracker shows (a
   * processed mark), which is then not left to its notice. With no mailbox, the next reload reads
   * every mailbox.
   */
  noteMailboxChange(mailbox?: MailboxId): void {
    if (mailbox !== undefined) this.#changed.add(mailbox);
    this.#onStoreChange(mailbox !== undefined ? "named" : "anonymous");
  }

  /**
   * A reconcile scan ran (#365): its entries are a fresh listing of the scope, so they are this
   * tracker's full read, with no listing of its own. It is taken in two steps. In the scan's own
   * turn, the index is replaced from the entries (`#adoptScope`): the listing and the replacement
   * share one turn, so no named read can fall between them and be overwritten, and any later named
   * read updates the index on top. The pass over the views, the costly part, runs in a turn of its
   * own, the next coalesced read (`ui.statusReloadCoalesceMs`), over the index as it then stands
   * (`#load`'s `overIndex`): every agent is read by the full read's rules, so a record with no
   * state write is still found, and names pending or heard meanwhile are read into the index
   * first, so the pass never shows an older state than a named read found.
   */
  #onReconcile(scan: ReconcileScan): void {
    this.#adoptScope(scan.entries);
    this.#onStoreChange("index");
  }

  /**
   * One journal follower batch (see the header): each mailbox it names asks for a read of that
   * agent. Its reconcile reasons ask for nothing here: the reconcile scheduler hears the same batch
   * and always scans after it (on a zero-delay timer, so after every subscriber of the batch), and
   * that scan is the full read (`#onReconcile`, #365). A notice names a mailbox by its directory
   * name, which `MailboxStore.mailboxNamed` maps to the store's id, and names one of any scope. A
   * mailbox whose notices all carry another scope's digest is skipped, since a reload would find
   * nothing of it to read (#343); one a notice named without a digest is read.
   */
  #onBatch(batch: JournalBatch): void {
    for (const changed of batch.changed) {
      if (!mayConcernScope(changed, this.#scopeDigest)) continue;
      const mailbox = this.#d.store.mailboxNamed(changed.mailbox);
      if (mailbox !== undefined) this.noteMailboxChange(mailbox);
    }
  }

  /**
   * A mailbox changed: re-read once the burst is over (`ui.statusReloadCoalesceMs`). A change that
   * names its mailbox (`named`) reads only that one (#211, see `#load`); an anonymous one (an hc
   * snapshot, a new terminal with no label) reads every mailbox, and so does a burst that holds any
   * anonymous one. A full read made meanwhile drops the pending one (#366, see `#load`). A
   * reconcile scan's (`index`, #365) passes over every agent of the index it replaced, listing
   * nothing; a burst that holds one and names reads those names into the index first.
   */
  #onStoreChange(change: "named" | "anonymous" | "index" = "anonymous"): void {
    const guard = this.#guard;
    if (guard === undefined || guard.disposed) return;
    if (change === "anonymous") this.#anonymous = true;
    if (change === "index") this.#indexPass = true;
    if (this.#reloadTimer !== undefined) return;
    this.#reloadTimer = guard.setTimeout(() => {
      this.#reloadTimer = undefined;
      const overIndex = this.#indexPass && !this.#anonymous;
      const targeted = !this.#anonymous && !this.#indexPass;
      this.#anonymous = false;
      this.#indexPass = false;
      // A wake-up that found the same mailboxes redraws nothing.
      if (this.#load(targeted, overIndex)) this.#project();
    }, this.#d.settings.ui.statusReloadCoalesceMs);
  }

  /**
   * A finished row that lingers (`ui.finishedRowLingerMs`) leaves the view by time alone, with no
   * event: redraw at the earliest linger end.
   */
  #scheduleLingerEnd(lingerEnds: number[]): void {
    const guard = this.#guard;
    const at = lingerEnds.length > 0 ? Math.min(...lingerEnds) : undefined;
    if (this.#lingerTimer?.at === at) return;
    this.#lingerTimer?.handle.cancel();
    this.#lingerTimer = undefined;
    if (at === undefined || guard === undefined || guard.disposed) return;
    const handle = guard.setTimeout(
      () => {
        this.#lingerTimer = undefined;
        this.#project();
      },
      Math.max(0, at - this.#d.clock.now()),
    );
    this.#lingerTimer = { at, handle };
  }

  /**
   * Re-reads the scope's mailboxes; false when what was read is exactly what the last read found.
   *
   * A full read lists the scope's state files (`store.scan`, served from the store's stat-validated
   * cache) and replaces the index. `overIndex` (a reconcile scan replaced the index, #365) takes
   * the index as that listing: it reads the named states into it as a targeted reload does, then
   * reads every agent as a full read does. `targeted` (every change in the burst named its
   * mailbox, #211) lists nothing: it reads only the named mailboxes' states into the index (`#readNamed`), unless
   * the last scan failed or a state read throws, either of which makes it a full read. A targeted reload re-reads the records of an
   * agent only when something shows it changed: its state differs from the one its view was built
   * on, a writer named it, it is new, or its view waits on a write that leaves its state alone (a
   * result the owner has not marked processed, a record the child has not acknowledged). The
   * journal names those writes too; the rule keeps them from waiting on a lost notice, and its
   * agents are few and short-lived. A write with no name (a lost notice) is found by the next full
   * read. Every other caller (start, an anonymous change, a relist, the end
   * of a reconcile pass that settled an agent, the periodic scan when no listing is recent) reads
   * everything.
   */
  #load(targeted = false, overIndex = false): boolean {
    const { identity } = this.#d;
    // A named read that cannot read a state falls back to the full read, whose failure handling
    // (warning, `#stale`, the retry) then applies.
    const scope =
      ((targeted || overIndex) && this.#scanFailure === undefined
        ? this.#readNamed()
        : undefined) ?? this.#readScope();
    if (scope === undefined) return true;
    // A full read (this pass, or a relist, a settle, the backstop) covers every change noted before
    // it, whatever its kind: the coalesced read pending for them would only repeat it.
    if (!targeted) {
      this.#anonymous = false;
      this.#indexPass = false;
      this.#reloadTimer?.cancel();
      this.#reloadTimer = undefined;
    }
    const entries = scope.filter((e) => e.state.ownerSessionId === identity.sessionId);
    this.#usage = indexUsage(
      scope.map(({ state }) => ({
        sessionId: state.piSessionId,
        ownerSessionId: state.ownerSessionId,
        ...(state.usage !== undefined ? { usage: state.usage } : {}),
      })),
    );
    const named = new Set(this.#changed);
    this.#changed.clear();
    const next = new Map<string, MailboxView>();
    // A child of ours with an assignment of its own in progress is waiting on its children.
    const waiting = new Set(
      scope.filter((e) => UNSETTLED.includes(e.state.lifecycle)).map((e) => e.state.ownerSessionId),
    );
    this.#loadDescendants(scope, entries, waiting);
    // The views an earlier read built that still hold, first, so that only the finished agents
    // that are read again take a content signature: all of them in one store call (#355), before
    // any of them is read, so a change in between only costs one more read next time.
    const unchanged = entries.map((entry) =>
      targeted && !named.has(entry.mailbox) ? this.#unchangedView(entry) : undefined,
    );
    const signatures = this.#signaturesOf(
      entries
        .filter((entry, i) => unchanged[i] === undefined && isFinished(entry.state))
        .map((entry) => entry.mailbox),
    );
    for (const [i, entry] of entries.entries()) {
      try {
        const view = unchanged[i] ?? this.#readView(entry, signatures.get(entry.mailbox));
        if (waiting.has(entry.state.piSessionId)) view.facts.waitingForChildren = true;
        next.set(entry.state.label, view);
        this.#unreadable.delete(`agent:${entry.state.label}`);
      } catch (error) {
        const previous = this.#views.get(entry.state.label);
        if (previous !== undefined) next.set(entry.state.label, previous);
        this.#warnUnreadable(
          "agent",
          "could not read an agent's mailbox",
          entry.state.label,
          error,
        );
      }
    }
    this.#views = next;
    for (const label of this.#viewSignatures.keys())
      if (!next.has(label)) this.#viewSignatures.delete(label);
    for (const label of this.#recordCaches.keys())
      if (!next.has(label)) this.#recordCaches.delete(label);
    const runs = new Set([...next.values()].map((v) => v.state.runId));
    for (const map of [this.#lastProgress, this.#blockedSince]) {
      for (const run of map.keys()) if (!runs.has(run)) map.delete(run);
    }
    for (const key of this.#reminders.keys()) {
      if (!runs.has(key.slice(0, key.indexOf(":")))) this.#reminders.delete(key);
    }
    const key = JSON.stringify([scope.map((e) => e.state), [...next], [...this.#descViews]]);
    const changed = key !== this.#loadKey;
    this.#loadKey = key;
    return changed;
  }

  /**
   * The tracker's own full read: lists the scope and replaces the index (`#adoptScope`). Undefined
   * when the scan failed; the index and the view keep their last state, and the names wait for the
   * next read.
   */
  #readScope(): MailboxEntry[] | undefined {
    const { store, identity, logger } = this.#d;
    let scope;
    try {
      // Cached (#212). Downstream, the cached state feeds the display, the dead-agent skip filter in
      // #reconcile (`finishedForGood`; settleDeadAgent re-reads fresh and checks run, core and
      // lifecycle), and the health and blocked notices (a stale view can only delay or add a
      // notice). The spend ceiling in #attendSpend re-reads the file before it interrupts. On NFS a
      // state another host wrote can be up to mailbox.stateCacheMaxMs late when it is read. The
      // reconcile scan reads every state fresh (#365, `#onReconcile`), so a cached state is looked
      // at afresh within journal.reconcileMs, and a named read does not step back from it (see
      // `#readNamed`). This listing itself has no such guard: it can replace a fresher state with
      // an older cached one until the next reconcile scan.
      scope = store.scan(identity.scopeId, { cached: true }).entries;
    } catch (error) {
      this.#stale = true;
      // Once when it starts failing (and again if the cause changes), not on every reload.
      const cause = describe(error);
      if (this.#scanFailure !== cause) {
        this.#scanFailure = cause;
        logger.warn(
          `could not scan mailboxes (${cause}); the agent list keeps its last state and the scan retries on the next change or periodic scan`,
          { error: cause },
        );
      }
      return undefined;
    }
    return this.#adoptScope(scope);
  }

  /**
   * A successful listing of the scope, the tracker's own or a reconcile scan's: ends a scan
   * failure, replaces the index and records the time (`#fullReadAt`). Returns a copy, since a
   * reconcile scan's array is frozen and shared with its other subscribers; neither it nor its
   * states are ever modified here.
   */
  #adoptScope(listed: readonly MailboxEntry[]): MailboxEntry[] {
    if (this.#scanFailure !== undefined) {
      this.#scanFailure = undefined;
      this.#d.logger.info("mailbox scan works again");
    }
    this.#index = new Map(listed.map((e) => [e.mailbox, e.state]));
    this.#fullReadAt = this.#d.clock.now();
    return [...listed];
  }

  /**
   * The targeted read: the named mailboxes' states, and those of the agents whose view waits on a
   * write that leaves the state alone (own agents and descendants, see `#load`), from the state
   * cache into the index; every other entry stays as the last read found it. A state that is gone
   * or of another scope leaves the index. Undefined when a state read throws (EACCES, EIO, ESTALE,
   * an invalid file): the caller then makes this reload a full read, which keeps the last view and
   * flags it stale when the scan fails too, and otherwise leaves out what it cannot read, as it
   * always has. A failed read is never taken for a gone mailbox. A cached state of the same run that
   * is older (`updatedAt`) than the one the index holds does not replace it: on NFS the state cache
   * can serve a file older than the one a reconcile scan read fresh, and the view must not step
   * back to it. `updatedAt` comes from several writers' clocks (the owner's and the child's, on
   * hosts that may differ): a clock stepped back, or skew between hosts, can make a state that is
   * truly newer look older and be refused here, until the next reconcile scan replaces the index
   * (within `journal.reconcileMs`).
   */
  #readNamed(): MailboxEntry[] | undefined {
    const { store, identity } = this.#d;
    const reread = new Set(this.#changed);
    for (const view of [...this.#views.values(), ...this.#descViews.values()])
      if (inFlight(view)) reread.add(view.mailbox);
    for (const mailbox of reread) {
      let state: AgentState | undefined;
      try {
        state = store.readState(mailbox, { cached: true });
      } catch {
        return undefined;
      }
      const known = this.#index.get(mailbox);
      // `#fetch` ignored the terminals of a session not known to be in this subtree, such as a new
      // descendant whose own read was still pending (#366): read what they launched too, if the
      // index lacks it. The loop visits what is added here, so a chain needs one read.
      if (state !== undefined && !this.#subtreeSessions.has(state.piSessionId))
        for (const term of this.#scopeTerms.values()) {
          if (term.labels[LABEL_OWNER] !== state.piSessionId) continue;
          const launched = this.#mailboxOf(term);
          if (launched !== undefined && this.#index.get(launched)?.runId !== term.labels[LABEL_RUN])
            reread.add(launched);
        }
      if (state === undefined || state.scopeId !== identity.scopeId) this.#index.delete(mailbox);
      else if (
        known === undefined ||
        known.runId !== state.runId ||
        known.updatedAt <= state.updatedAt
      )
        this.#index.set(mailbox, state);
    }
    return [...this.#index].map(([mailbox, state]) => ({ mailbox, state }));
  }

  /**
   * The view an earlier read built for `entry`, with its fresh state, when nothing shows the mailbox
   * changed: same mailbox and run, same state write (`updatedAt`) and lifecycle, nothing pending,
   * and the last read of it succeeded (a view kept after a failed read is older than its mailbox).
   */
  #unchangedView(entry: MailboxEntry): MailboxView | undefined {
    const { state, mailbox } = entry;
    const previous = this.#views.get(state.label);
    if (
      previous === undefined ||
      previous.mailbox !== mailbox ||
      previous.state.runId !== state.runId ||
      previous.state.updatedAt !== state.updatedAt ||
      previous.state.lifecycle !== state.lifecycle ||
      inFlight(previous) ||
      this.#unreadable.has(`agent:${state.label}`)
    )
      return undefined;
    const { waitingForChildren: _w, ...facts } = previous.facts;
    return { ...previous, state, facts: { ...facts, state } };
  }

  /**
   * The view of one of our own mailboxes. A finished agent (settled or exited) whose state and
   * mailbox contents are exactly what the last read saw gets that view again, because reading it
   * means listing and validating every record it ever had. Anything that could change what the
   * view shows (a record, a processed mark, a state write) changes its content signature, which
   * `#load` takes for every finished agent it reads (`signature`; undefined for an unfinished agent,
   * or when the store could not take one, and then the mailbox is read in full).
   */
  #readView(entry: MailboxEntry, signature: string | undefined): MailboxView {
    const { store, settings } = this.#d;
    const { state, mailbox } = entry;
    const finished = isFinished(state);
    const previous = this.#views.get(state.label);
    if (
      signature !== undefined &&
      previous !== undefined &&
      previous.mailbox === mailbox &&
      previous.state.runId === state.runId &&
      previous.state.updatedAt === state.updatedAt &&
      previous.state.lifecycle === state.lifecycle &&
      this.#viewSignatures.get(state.label) === signature
    ) {
      const { waitingForChildren: _w, ...facts } = previous.facts;
      return { ...previous, state, facts: { ...facts, state } };
    }
    // An unfinished agent keeps its parsed records between reads; a finished one is cached whole
    // by signature above, so its record cache is dropped.
    let cache: MailboxRecordCache | undefined;
    if (finished) this.#recordCaches.delete(state.label);
    else {
      cache = this.#recordCaches.get(state.label) ?? new MailboxRecordCache();
      this.#recordCaches.set(state.label, cache);
    }
    const view = readMailboxView(store, settings, mailbox, state, cache);
    if (signature !== undefined) this.#viewSignatures.set(state.label, signature);
    else this.#viewSignatures.delete(state.label);
    return view;
  }

  /**
   * The content signatures of `mailboxes`, in one store call and none for an empty list. The port
   * does not throw; a throw anyway leaves every mailbox without one, so each is read in full and a
   * read that fails is reported per agent, as it would be without the cache.
   */
  #signaturesOf(mailboxes: readonly MailboxId[]): ReadonlyMap<MailboxId, string> {
    if (mailboxes.length === 0) return new Map();
    try {
      return this.#d.store.contentSignatures(mailboxes);
    } catch {
      return new Map();
    }
  }

  /** Warns when a mailbox's read failure is new or changed; silent while the same cause persists. */
  #warnUnreadable(kind: string, message: string, label: string, error: unknown): void {
    const cause = describe(error);
    const key = `${kind}:${label}`;
    if (this.#unreadable.get(key) === cause) return;
    this.#unreadable.set(key, cause);
    this.#d.logger.warn(message, { label, error: cause });
  }

  /**
   * Reads every descendant below our own children: the reap walk over the scope's mailboxes and
   * terminals. A mailbox that cannot be read keeps its previous view.
   */
  #loadDescendants(
    scope: MailboxEntry[],
    owned: readonly MailboxEntry[],
    waiting: ReadonlySet<string>,
  ): void {
    const { store, settings } = this.#d;
    const world: ScopeWorld = {
      coreId: this.#coreId ?? "",
      terminals: [...this.#terms.values(), ...this.#scopeTerms.values()],
      scope,
    };
    const levels = walkSubtree(
      world,
      owned.map((e) => targetOf(world, e)),
    );
    const labelOf = new Map(scope.map((e) => [e.state.piSessionId, e.state.label]));
    const next = new Map<string, MailboxView>();
    for (const target of levels.slice(1).flat()) {
      if (target.state === undefined || target.mailbox === undefined) continue;
      try {
        // An unchanged state with nothing in flight reuses its view: only changed mailboxes are
        // listed again. A pending result or unacknowledged record can change without a state
        // write (the owner marks it processed), so such a view is always re-read.
        const previous = this.#descViews.get(target.label);
        const base =
          previous !== undefined &&
          previous.state.runId === target.state.runId &&
          previous.state.updatedAt === target.state.updatedAt &&
          !inFlight(previous)
            ? previous
            : readMailboxView(store, settings, target.mailbox, target.state);
        const { parentLabel: _p, waitingForChildren: _w, ...facts } = base.facts;
        const view: MailboxView = {
          ...base,
          state: target.state,
          facts: { ...facts, state: target.state },
        };
        const parent = labelOf.get(target.state.ownerSessionId);
        if (parent !== undefined) view.facts.parentLabel = parent;
        if (waiting.has(target.state.piSessionId)) view.facts.waitingForChildren = true;
        next.set(target.label, view);
        this.#unreadable.delete(`descendant:${target.label}`);
      } catch (error) {
        const previous = this.#descViews.get(target.label);
        if (previous !== undefined) next.set(target.label, previous);
        this.#warnUnreadable(
          "descendant",
          "could not read a descendant's mailbox",
          target.label,
          error,
        );
      }
    }
    this.#descViews = next;
    this.#descRuns = new Set([...next.values()].map((v) => v.state.runId));
    this.#subtreeSessions = new Set([...owned, ...next.values()].map((v) => v.state.piSessionId));
  }

  // -- projection -----------------------------------------------------------------------------

  #byRun(): Map<string, HcTerminal> {
    const byRun = new Map<string, HcTerminal>();
    for (const term of [...this.#scopeTerms.values(), ...this.#terms.values()]) {
      const run = term.labels[LABEL_RUN];
      if (run !== undefined) byRun.set(run, term);
    }
    return byRun;
  }

  #coreMismatch(state: AgentState): boolean {
    return (
      this.#coreId !== undefined && state.coreId !== undefined && state.coreId !== this.#coreId
    );
  }

  #hcFacts(state: AgentState, byRun: Map<string, HcTerminal>): HcFacts {
    const recorded = state.terminalId !== undefined ? { terminalId: state.terminalId } : {};
    if (this.#unavailable || !this.#listed || this.#coreMismatch(state))
      return { liveness: "unknown", activity: "unknown", ...recorded };
    const term = byRun.get(state.runId);
    if (term !== undefined) {
      const live = term.state === "live";
      const status = term.status;
      return {
        liveness: live ? "live" : "finished",
        activity: live ? (status?.state ?? "unknown") : "unknown",
        ...(live && status?.state === "blocked" && typeof status.kind === "string"
          ? { blockedKind: status.kind }
          : {}),
        terminalId: term.address,
      };
    }
    if (this.#goneRuns.has(state.runId))
      return { liveness: "removed", activity: "unknown", ...recorded };
    // Absent from a partial snapshot: not proof of removal until the relist lands.
    if (this.#partial) return { liveness: "unknown", activity: "unknown", ...recorded };
    // Absent from an authoritative list. A launch still inside its startup window has no terminal
    // yet; anything else has none left.
    return this.#launching(state)
      ? { liveness: "unknown", activity: "unknown", ...recorded }
      : { liveness: "removed", activity: "unknown", ...recorded };
  }

  /**
   * The launching call still owns this agent's startup and rollback: its startup wait, then the
   * rollback's stop (grace, verification and one status poll), whose kill reports `finished`.
   */
  #launching(state: AgentState): boolean {
    const { launch, delegation } = this.#d.settings;
    const window =
      launch.startupTimeoutMs +
      delegation.stopGraceMs +
      delegation.stopVerifyTimeoutMs +
      launch.statusPollMs;
    return state.lifecycle === "starting" && this.#d.clock.now() - state.updatedAt < window;
  }

  #project(): void {
    const guard = this.#guard;
    if (guard?.disposed) return;
    const { settings, clock } = this.#d;
    const now = clock.now();
    const byRun = this.#byRun();
    const rowSettings = {
      interruptRecoveryGraceMs: settings.delegation.interruptRecoveryGraceMs,
      inactivityMs: settings.health.inactivityMs,
    };
    const next = new Map<string, Agent>();
    const lingerEnds: number[] = [];
    for (const [label, view] of this.#views) {
      const { state } = view;
      const facts = this.#hcFacts(state, byRun);
      const merged = mergeStatus(view.facts, facts);
      const progress = this.#lastProgress.get(state.runId);
      const lastActivityAt = Math.max(merged.lastActivityAt ?? 0, progress ?? 0);
      const status: AgentStatus = {
        ...(lastActivityAt > 0 ? { ...merged, lastActivityAt } : merged),
        ...this.#usageOf(state),
        ...tasksOf(state),
        ...(state.contextPercent !== undefined ? { contextPercent: state.contextPercent } : {}),
      };
      const row = toViewRow(status, view.facts, now, rowSettings, {
        ...(status.treeUsage !== undefined ? { usage: status.treeUsage } : {}),
        ...tasksOf(state),
        sessionId: state.piSessionId,
        ...(state.model !== undefined ? { model: state.model } : {}),
        ...(state.thinking !== undefined ? { thinking: state.thinking } : {}),
        ...(state.contextPercent !== undefined ? { contextPercent: state.contextPercent } : {}),
        ...(status.lifecycle === "starting"
          ? {
              startupTransition: {
                runId: state.runId,
                ...(state.activeRequestId !== undefined
                  ? { activeRequestId: state.activeRequestId }
                  : {}),
              },
            }
          : {}),
      });
      next.set(label, { status, row });
      if (
        status.finishedAt !== undefined &&
        !settings.ui.showFinishedAgents &&
        !hidesFinished(status, now, settings.ui)
      )
        lingerEnds.push(status.finishedAt + settings.ui.finishedRowLingerMs);
      this.#trackBlocked(status, now);
      this.#trackTurns(status, byRun);
    }
    this.#agents = next;
    this.#descendants = new Map();
    for (const [label, view] of this.#descViews) {
      if (next.has(label)) continue;
      const { state } = view;
      const status: AgentStatus = {
        ...mergeStatus(view.facts, this.#hcFacts(state, byRun)),
        ...this.#usageOf(state),
        ...tasksOf(state),
        ...(state.contextPercent !== undefined ? { contextPercent: state.contextPercent } : {}),
      };
      const row = toViewRow(status, view.facts, now, rowSettings, {
        ...tasksOf(state),
        sessionId: state.piSessionId,
        ...(state.model !== undefined ? { model: state.model } : {}),
        ...(state.thinking !== undefined ? { thinking: state.thinking } : {}),
        ...(state.contextPercent !== undefined ? { contextPercent: state.contextPercent } : {}),
        ...(status.treeUsage !== undefined ? { usage: status.treeUsage } : {}),
      });
      this.#descendants.set(label, { status, row });
      if (
        status.finishedAt !== undefined &&
        !settings.ui.showFinishedAgents &&
        !hidesFinished(status, now, settings.ui)
      )
        lingerEnds.push(status.finishedAt + settings.ui.finishedRowLingerMs);
    }
    this.#scheduleLingerEnd(lingerEnds);
    this.#alertCoreMismatch();
    this.#scheduleCloses();
    this.#emit();
  }

  /** An agent's own usage and its tree usage, each only when known. */
  #usageOf(state: AgentState): Pick<AgentStatus, "usage" | "treeUsage"> {
    const tree = this.#usage.tree(state.piSessionId);
    return {
      ...(state.usage !== undefined ? { usage: state.usage } : {}),
      ...(tree !== undefined ? { treeUsage: tree } : {}),
    };
  }

  // -- close on result ------------------------------------------------------------------------

  /**
   * A finished child whose terminal hc still holds is closed `closeOnResultDelayMs` after the
   * owner consumed its result. Anything that makes it unfinished meanwhile (a steer, reply or
   * resume) cancels the timer; Delegation.closeAfterResult re-checks before it kills. Each finished
   * state is tried once, so a refused or failed close is not retried in a loop.
   */
  #scheduleCloses(): void {
    const { closeFinished, settings } = this.#d;
    const guard = this.#guard;
    if (closeFinished === undefined || guard === undefined || guard.disposed) return;
    const wanted = new Map<string, AgentStatus>();
    const heldRuns = this.#heldRuns;
    heldRuns.clear();
    const finishedRuns = new Set<string>();
    if (settings.delegation.closeOnResult) {
      for (const { status } of this.#agents.values()) {
        if (!closableOnSettle(status)) continue;
        finishedRuns.add(status.runId);
        if (this.#closeTried.has(`${status.runId}:${status.finishedAt}`)) continue;
        if (this.#holdsForTasks(status, guard)) continue;
        wanted.set(status.runId, status);
      }
    }
    for (const run of this.#holdSince.keys())
      if (!finishedRuns.has(run)) this.#holdSince.delete(run);
    for (const [run, timer] of this.#holdTimers) {
      if (heldRuns.has(run)) continue;
      timer.cancel();
      this.#holdTimers.delete(run);
    }
    for (const [run, timer] of this.#closeTimers) {
      if (wanted.has(run)) continue;
      timer.cancel();
      this.#closeTimers.delete(run);
    }
    for (const [run, status] of wanted) {
      if (this.#closeTimers.has(run)) continue;
      const timer = guard.setTimeout(() => {
        this.#closeTimers.delete(run);
        const closing = this.#guarded(() => this.#close(status, closeFinished));
        this.#closing.add(closing);
        void closing.finally(() => this.#closing.delete(closing));
      }, settings.delegation.closeOnResultDelayMs);
      this.#closeTimers.set(run, timer);
    }
  }

  /**
   * The child handed back with pi-bg tasks still running (its last state summary says so) and its
   * terminal is live: the terminal stays open until they end or `closeOnResultHoldMs` has passed
   * since this was first seen (per run, so summary changes do not restart it). No summary (pi-bg
   * absent, no reply, unknown contract version), a dead terminal or a hold of 0 never holds.
   * Expiry re-runs the scheduler.
   */
  #holdsForTasks(status: AgentStatus, guard: LifecycleGuard): boolean {
    const holdMs = this.#d.settings.delegation.closeOnResultHoldMs;
    if (holdMs <= 0 || status.liveness !== "live" || (status.backgroundTasks?.count ?? 0) === 0)
      return false;
    const now = this.#d.clock.now();
    const since = this.#holdSince.get(status.runId) ?? now;
    this.#holdSince.set(status.runId, since);
    const remaining = since + holdMs - now;
    if (remaining <= 0) return false;
    this.#heldRuns.add(status.runId);
    if (!this.#holdTimers.has(status.runId)) {
      const timer = guard.setTimeout(() => {
        this.#holdTimers.delete(status.runId);
        this.#scheduleCloses();
      }, remaining);
      this.#holdTimers.set(status.runId, timer);
    }
    return true;
  }

  async #close(
    seen: AgentStatus,
    closeFinished: NonNullable<StatusTrackerDeps["closeFinished"]>,
  ): Promise<void> {
    const current = this.#agents.get(seen.label)?.status;
    if (current?.runId !== seen.runId || !closableOnSettle(current)) return;
    this.#closeTried.add(`${current.runId}:${current.finishedAt}`);
    const out = await closeFinished(current.label, current.runId, this.#guard!.signal);
    if (out.ok) {
      this.#d.logger.info("closed a finished agent's terminal", {
        label: current.label,
        stopped: out.value.stopped,
        ...(out.value.tasks.length > 0 ? { tasks: out.value.tasks } : {}),
      });
      for (const warning of out.value.warnings)
        this.#d.logger.warn(warning, { label: current.label });
    } else {
      this.#d.logger.warn("close on result did not close the agent", {
        label: current.label,
        code: out.error.code,
        message: out.error.message,
      });
    }
    // Stopped meanwhile (stop waits for this close): there is no view left to refresh.
    if (this.#guard?.disposed) return;
    await this.refresh(this.#guard?.signal);
  }

  #trackBlocked(status: AgentStatus, now: number): void {
    const run = status.runId;
    if (status.liveness === "live" && status.activity === "blocked") {
      if (this.#blockedSince.has(run)) return;
      this.#blockedSince.set(run, now);
      // Do not wait for the next periodic scan to report a prompt that has been open long enough.
      this.#guard?.setTimeout(() => this.#scan(), this.#d.settings.health.blockedAttentionMs);
    } else {
      this.#blockedSince.delete(run);
      this.#reminders.delete(`${run}:blocked`);
    }
  }

  #trackTurns(status: AgentStatus, byRun: Map<string, HcTerminal>): void {
    const requestId = status.activeRequestId;
    if (requestId === undefined || this.#turnBaseline.has(requestId)) return;
    const term = byRun.get(status.runId);
    if (term === undefined || term.state !== "live") return;
    // A fresh launch starts at turn 0; a request first seen mid-run counts from now on.
    this.#turnBaseline.set(
      requestId,
      STARTING_LIFECYCLES.includes(status.lifecycle) ? 0 : (term.turn ?? 0),
    );
  }

  #alertCoreMismatch(): void {
    if (this.#coreId === undefined) return;
    const affected: string[] = [];
    for (const { state } of this.#views.values()) {
      if (!this.#coreMismatch(state)) continue;
      const key = `${state.runId}:${this.#coreId}`;
      if (this.#coreAlerted.has(key)) continue;
      this.#coreAlerted.add(key);
      affected.push(`${state.label} (launched under core ${state.coreId})`);
    }
    if (affected.length === 0) return;
    try {
      this.#d.notifier.alert(
        `hc is now core ${this.#coreId}, but these agents were launched under another core: ${affected.join(", ")}. Their terminals cannot be checked here, so their state is unknown and nothing was stopped or removed. Reconnect to the original core (check HC_SOCKET and HC_SESSION), or stop them there.`,
        "error",
      );
    } catch (error) {
      this.#d.logger.warn("alert about a core change failed", { error: describe(error) });
    }
  }

  #emit(): void {
    if (this.#guard?.disposed) return;
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener();
      } catch (error) {
        this.#d.logger.warn("a status listener threw", { error: describe(error) });
      }
    }
  }

  // -- dead terminals -------------------------------------------------------------------------

  /**
   * Settles every agent (or those of `runs`) whose terminal is provably dead, then reads the scope
   * once if any settlement may have changed it (#364): one read per pass, not one per agent, and
   * none when every agent was already finished.
   */
  async #reconcile(runs?: ReadonlySet<string>): Promise<void> {
    if (!this.#listed || this.#unavailable || this.#coreId === undefined) return;
    // An hc event right after a snapshot whose read is still pending (#366): take that read now. The
    // view may lack this run (launched while hc was away) or hold it as still starting, and nothing
    // repeats the event. A pass over every run needs no such care: the relist or the next one does.
    if (runs !== undefined && this.#anonymous && this.#load()) this.#project();
    const byRun = this.#byRun();
    let changed = false;
    try {
      // #views is replaced, never mutated, so this iteration is stable across awaits.
      for (const view of this.#views.values()) {
        const { state } = view;
        if (runs !== undefined && !runs.has(state.runId)) continue;
        if (this.#guard?.disposed) return;
        if (this.#coreMismatch(state) || this.#launching(state)) continue;
        if (runs === undefined && finishedForGood(state)) continue;
        const term = byRun.get(state.runId);
        let dead: DeadFacts | undefined;
        if (term !== undefined) {
          if (term.state === "finished")
            dead = {
              terminalId: term.address,
              reason: term.reason ?? null,
              exitCode: term.exit_code ?? null,
              signal: term.signal ?? null,
              gone: false,
              coreId: this.#coreId,
            };
        } else if (this.#goneRuns.has(state.runId)) {
          // hc said `removed`: no need to ask again.
          dead = {
            ...(state.terminalId !== undefined ? { terminalId: state.terminalId } : {}),
            gone: true,
            coreId: this.#coreId,
          };
        } else dead = await this.#verifyAbsent(state);
        if (dead !== undefined && (await this.#settle(view, dead))) changed = true;
      }
    } finally {
      if (changed && !this.#guard?.disposed) {
        this.#load();
        this.#project();
      }
    }
  }

  /** The terminal is not in the list: confirm with hc before treating it as gone. */
  async #verifyAbsent(state: AgentState): Promise<DeadFacts | undefined> {
    const gone: DeadFacts = {
      ...(state.terminalId !== undefined ? { terminalId: state.terminalId } : {}),
      gone: true,
      coreId: this.#coreId,
    };
    if (state.terminalId === undefined) return gone;
    try {
      const found = await this.#d.hc.get(state.terminalId, this.#guard?.signal);
      if (found === undefined) return gone;
      if (found.labels[LABEL_RUN] !== state.runId) {
        // Reused or relabelled: it is not this run's terminal, so this run's process is gone.
        return gone;
      }
      this.#terms.set(found.address, found);
      this.#project();
      return found.state === "finished"
        ? {
            terminalId: found.address,
            reason: found.reason ?? null,
            exitCode: found.exit_code ?? null,
            signal: found.signal ?? null,
            gone: false,
            coreId: this.#coreId,
          }
        : undefined;
    } catch (error) {
      if (isAbortError(error)) throw error;
      this.#d.logger.warn("could not confirm a missing terminal; leaving the agent as it is", {
        label: state.label,
        error: describe(error),
      });
      return undefined;
    }
  }

  /**
   * Settles one dead agent; true when that may have changed its mailbox (`settleChanged`), which
   * the caller then reads once for the whole pass. A run another call is settling is left to it,
   * and so is the read: that call's pass reads after it.
   */
  async #settle(view: MailboxView, dead: DeadFacts): Promise<boolean> {
    const { state } = view;
    if (this.#settling.has(state.runId)) return false;
    this.#settling.add(state.runId);
    try {
      const outcome = await settleDeadAgent(
        { ...this.#d, hc: this.#d.hc, store: this.#d.store },
        view.mailbox,
        state.runId,
        dead,
        this.#guard?.signal,
      );
      if (outcome.marked && dead.reason != null && HOLDER_LOSS_REASONS.includes(dead.reason))
        this.#addToLossBatch(view.mailbox, state, dead.reason);
      if (outcome.held === undefined) this.#settleHeld.delete(state.runId);
      else this.#noteHeldSettle(state, outcome.held);
      // A view that was not finished for good but whose fresh read was is stale (its state write
      // has not been read yet): read again, or a normal finish shows as a crash until then.
      return settleChanged(outcome) || !finishedForGood(state);
    } catch (error) {
      if (isAbortError(error) || this.#guard?.signal.aborted) throw error;
      // One agent's failure must not stop the pass: the others still settle and get their notices.
      const cause = describe(error);
      const text = `could not settle agent "${state.label}" (${cause}); its result is not recorded yet and a later scan retries. If it stays, fix what the error names`;
      if (!this.#settleFailed.has(state.runId)) {
        this.#settleFailed.add(state.runId);
        this.#d.logger.warn(text, { label: state.label, error: cause });
      }
      this.#alertSettle(state.runId, text);
      // It may have written before it failed.
      return true;
    } finally {
      this.#settling.delete(state.runId);
    }
  }

  /**
   * Two settlers overlap for a moment in normal use, so the owner is told only once the same
   * process has held the claim for longer than a settle may wait for its mailbox
   * (`lock.assignmentWaitMs`).
   */
  #noteHeldSettle(state: AgentState, held: SettleClaimHeld): void {
    const now = this.#d.clock.now();
    const first = this.#settleHeld.get(state.runId);
    if (first === undefined || first.pid !== held.pid)
      this.#settleHeld.set(state.runId, { pid: held.pid, since: now });
    else if (now - first.since > this.#d.settings.lock.assignmentWaitMs)
      this.#alertSettle(
        state.runId,
        `agent "${state.label}" is not settled, so its result is not recorded: ${describeHeldClaim(held)}`,
      );
  }

  /** Tells the owner once per run; a pi session shows neither `info` nor `warn` log lines. */
  #alertSettle(runId: string, text: string): void {
    if (this.#settleAlerted.has(runId)) return;
    try {
      this.#d.notifier.alert(`pelegate ${text}.`, "warning");
      this.#settleAlerted.add(runId);
    } catch (error) {
      this.#d.logger.warn("alert about a settle failed", { error: describe(error) });
    }
  }

  // -- holder loss (FM-22) --------------------------------------------------------------------

  #addToLossBatch(mailbox: MailboxId, state: AgentState, reason: string): void {
    this.#lossBatch.set(state.runId, {
      agent: {
        label: state.label,
        definition: state.definition,
        ...(state.piSessionFile !== undefined ? { sessionFile: state.piSessionFile } : {}),
        ...(ranOnClaude(this.#d.store, mailbox, state) ? { claude: true } : {}),
      },
      reason,
    });
    if (this.#lossTimer !== undefined) return;
    this.#lossTimer = this.#guard?.setTimeout(
      () => this.#flushLossBatch(),
      this.#d.settings.health.holderLossBurstMs,
    );
  }

  async #flushLossBatch(): Promise<void> {
    this.#lossTimer = undefined;
    const batch = [...this.#lossBatch.values()];
    this.#lossBatch.clear();
    if (batch.length === 0) return;
    const agents: ResumableAgent[] = [];
    for (const { agent } of batch) agents.push(await this.#withExistingSession(agent));
    if (this.#guard?.disposed) return;
    const reasons = [...new Set(batch.map((b) => b.reason))];
    this.#deliver(holderLossNotice(agents, reasons, this.#d.settings.health.attentionMaxListed));
  }

  async #withExistingSession(agent: ResumableAgent): Promise<ResumableAgent> {
    if (agent.sessionFile === undefined) return agent;
    try {
      const found = await this.#d.sessions.locate({ path: agent.sessionFile }, this.#guard?.signal);
      if (found !== undefined) return { ...agent, sessionFile: found.path };
    } catch (error) {
      if (isAbortError(error)) throw error;
    }
    return { label: agent.label, definition: agent.definition };
  }

  // -- attention ------------------------------------------------------------------------------

  async #scan(): Promise<void> {
    if (this.#scanning || this.#guard?.disposed) return;
    this.#scanning = true;
    try {
      await traced(this.#d, "status", "scan", async () => {
        // The health checks work on the current views. The scope is listed here only as a backstop
        // (#365): while the last listing failed (each tick retries it), or once no listing has
        // come for one reconcile interval plus one tick, which is when the reconcile scan stopped
        // reaching this tracker (its scan throws, or no scheduler runs).
        const { settings, clock } = this.#d;
        if (
          this.#scanFailure !== undefined ||
          this.#fullReadAt === undefined ||
          clock.now() - this.#fullReadAt >=
            settings.journal.reconcileMs + settings.health.staleScanMs
        )
          this.#load();
        this.#project();
        await this.#reconcile();
        const active = new Set<string>();
        for (const agent of this.#agents.values()) {
          if (this.#guard?.disposed) return;
          if (agent.status.activeRequestId !== undefined) active.add(agent.status.activeRequestId);
          await this.#attend(agent);
        }
        for (const id of this.#turnBaseline.keys())
          if (!active.has(id)) this.#turnBaseline.delete(id);
        for (const key of this.#interrupted) {
          if (!active.has(key.slice(0, key.indexOf(":")))) this.#interrupted.delete(key);
        }
      });
    } finally {
      this.#scanning = false;
    }
  }

  async #attend(agent: Agent): Promise<void> {
    const { status } = agent;
    const view = this.#views.get(status.label);
    if (view === undefined || view.state.runId !== status.runId) return;
    if (status.liveness !== "live") {
      this.#clearReminders(status.runId);
      return;
    }
    const now = this.#d.clock.now();
    this.#attendHealth(view, agent, now);
    await this.#attendBlocked(view, agent, now);
    await this.#attendSpend(view, agent, now);
  }

  #clearReminders(runId: string): void {
    for (const key of this.#reminders.keys())
      if (key.startsWith(`${runId}:`)) this.#reminders.delete(key);
  }

  #attendHealth(view: MailboxView, { status, row }: Agent, now: number): void {
    const { state, facts } = view;
    const input: HealthInput = {
      liveness: status.liveness,
      presentation: row.state,
      ...(status.activeRequestId !== undefined ? { activeRequestId: status.activeRequestId } : {}),
      ...(status.lastActivityAt !== undefined ? { lastActivityAt: status.lastActivityAt } : {}),
      ...(status.pendingAskId !== undefined ? { pendingAskId: status.pendingAskId } : {}),
      ...(status.pendingApproval !== undefined
        ? { pendingApprovalId: status.pendingApproval.id }
        : {}),
      interruptPending: row.interruptRecovery !== undefined || state.pendingInterrupt !== undefined,
      resultPending: facts.completionPending,
      ...(row.interruptRecovery !== undefined ? { interruptRecovery: row.interruptRecovery } : {}),
      ...(facts.unacknowledged !== undefined
        ? {
            unacknowledged: {
              id: facts.unacknowledged.id,
              kind: facts.unacknowledged.kind,
              createdAt: facts.unacknowledged.createdAt,
            },
          }
        : {}),
    };
    const key = `${state.runId}:health`;
    const assessment = assessHealth(input, this.#reminders.get(key), now, this.#d.settings.health);
    if (assessment.condition === "none") {
      this.#reminders.delete(key);
      return;
    }
    if (!assessment.due) return;
    // A handoff notice names a record the child has not read; say whether the child is merely busy
    // (recent activity) or has gone quiet, since that changes what the owner should do.
    const busy =
      assessment.condition === "handoff" &&
      status.liveness === "live" &&
      status.lastActivityAt !== undefined &&
      now - status.lastActivityAt < this.#d.settings.health.inactivityMs;
    const sent = this.#deliver(
      healthNotice({
        label: state.label,
        runId: state.runId,
        ...(status.activeRequestId !== undefined ? { requestId: status.activeRequestId } : {}),
        condition: assessment.condition,
        // Asked only for the one notice whose text differs: this is a hot path.
        ...(assessment.condition === "stale" && ranOnClaude(this.#d.store, view.mailbox, state)
          ? { claude: true }
          : {}),
        pendingMs: assessment.pendingMs,
        nextMs: assessment.intervalMs,
        ...(busy ? { busy } : {}),
        ...(row.interruptRecovery !== undefined ? { recovery: row.interruptRecovery } : {}),
        ...(facts.unacknowledged !== undefined ? { recordKind: facts.unacknowledged.kind } : {}),
      }),
    );
    // A failed delivery is retried at the next scan: the reminder is only recorded on success.
    if (sent)
      this.#reminders.set(
        key,
        recordAttention(now, assessment.episode, assessment.intervalMs, this.#reminders.get(key)),
      );
  }

  async #attendBlocked(view: MailboxView, { status }: Agent, now: number): Promise<void> {
    const { state } = view;
    const since = this.#blockedSince.get(state.runId);
    const requestId = status.activeRequestId;
    if (
      since === undefined ||
      requestId === undefined ||
      status.pendingAskId !== undefined ||
      status.terminalId === undefined ||
      now - since < this.#d.settings.health.blockedAttentionMs
    )
      return;
    const key = `${state.runId}:blocked`;
    const episode = `blocked:${requestId}`;
    const reminder = this.#reminders.get(key);
    if (!attentionDue(reminder, episode, now)) return;
    const intervalMs = nextAttentionInterval(reminder, episode, this.#d.settings.health);
    let excerpt: string | undefined;
    let truncated = false;
    try {
      const read = await this.#d.hc.read(
        status.terminalId,
        { lines: this.#d.settings.inspect.lines },
        this.#guard?.signal,
      );
      const cut = tailBytes(read.text.trimEnd(), this.#d.settings.inspect.maxBytes);
      excerpt = cut.text;
      truncated = cut.truncated || !read.complete;
    } catch (error) {
      if (isAbortError(error)) throw error;
      this.#d.logger.warn("could not read a blocked agent's screen", {
        label: state.label,
        error: describe(error),
      });
    }
    // The read took time: only announce a prompt that is still the same one.
    const current = this.#agents.get(state.label)?.status;
    if (
      this.#guard?.disposed ||
      current?.runId !== state.runId ||
      current.activity !== "blocked" ||
      current.activeRequestId !== requestId
    )
      return;
    // A defer_agent during the read pushed this reminder out: do not re-send over it.
    const fresh = this.#reminders.get(key);
    if (!attentionDue(fresh, episode, now)) return;
    const sent = this.#deliver(
      blockedNotice({
        label: state.label,
        runId: state.runId,
        requestId,
        ...(status.blockedKind !== undefined ? { blockedKind: status.blockedKind } : {}),
        blockedMs: now - since,
        nextMs: intervalMs,
        ...(excerpt !== undefined ? { excerpt, excerptTruncated: truncated } : {}),
      }),
    );
    if (sent) this.#reminders.set(key, recordAttention(now, episode, intervalMs, fresh));
  }

  async #attendSpend(view: MailboxView, { status }: Agent, now: number): Promise<void> {
    const { state } = view;
    const requestId = status.activeRequestId;
    const terminalId = status.terminalId;
    if (requestId === undefined || terminalId === undefined) return;
    const { delegation } = this.#d.settings;
    const term = this.#terms.get(terminalId);
    const turns = (term?.turn ?? 0) - (this.#turnBaseline.get(requestId) ?? term?.turn ?? 0);
    const wallClock = view.requestCreatedAt === undefined ? 0 : now - view.requestCreatedAt;
    const checks = [
      { ceiling: "turns" as const, actual: turns, limit: delegation.maxTurnsPerAssignment },
      {
        ceiling: "wallClock" as const,
        actual: wallClock,
        limit: delegation.maxAssignmentWallClockMs,
      },
    ];
    let confirmed: boolean | undefined;
    for (const { ceiling, actual, limit } of checks) {
      if (limit === 0 || actual < limit) continue;
      const key = `${state.runId}:spend-${ceiling}`;
      const episode = `spend:${ceiling}:${requestId}`;
      const reminder = this.#reminders.get(key);
      if (!attentionDue(reminder, episode, now)) continue;
      // The view is cached (#212): before acting on it, confirm with the file that this run still
      // has this request active. A different state skips quietly; the next scan re-evaluates.
      confirmed ??= this.#stillActive(view, requestId);
      if (!confirmed) return;
      const intervalMs = nextAttentionInterval(reminder, episode, this.#d.settings.health);
      const interruptKey = `${requestId}:${ceiling}`;
      let interrupted = this.#interrupted.has(interruptKey);
      let interruptError: string | undefined;
      if (!interrupted) {
        try {
          // Interrupt, never kill (R9): the owner decides what happens to the work.
          await this.#d.hc.interrupt(terminalId, {}, this.#guard?.signal);
          this.#interrupted.add(interruptKey);
          interrupted = true;
        } catch (error) {
          if (isAbortError(error)) throw error;
          interruptError = describe(error);
        }
      }
      if (this.#guard?.disposed) return;
      // A defer_agent during the interrupt pushed this reminder out: do not re-send over it.
      const fresh = this.#reminders.get(key);
      if (!attentionDue(fresh, episode, now)) continue;
      const sent = this.#deliver(
        spendNotice({
          label: state.label,
          runId: state.runId,
          requestId,
          ceiling,
          actual,
          limit,
          interrupted,
          ...(interruptError !== undefined ? { interruptError } : {}),
          nextMs: intervalMs,
        }),
      );
      if (sent) this.#reminders.set(key, recordAttention(now, episode, intervalMs, fresh));
    }
  }

  /**
   * Whether the mailbox's own state.json (a fresh read, not the cached scan) still names this run
   * and `requestId` as the active assignment. An unreadable state counts as not confirmed.
   */
  #stillActive(view: MailboxView, requestId: string): boolean {
    try {
      const fresh = this.#d.store.readState(view.mailbox);
      return (
        fresh !== undefined &&
        fresh.runId === view.state.runId &&
        fresh.coreId === view.state.coreId &&
        fresh.activeRequestId === requestId
      );
    } catch {
      return false;
    }
  }

  /** True when the Notifier accepted the notice. */
  #deliver(notice: Parameters<Notifier["deliver"]>[0]): boolean {
    // Our owner is stopping us and our subtree: a notice now would only wake us. It is held, not
    // dropped: false means "not sent", so the next scan retries it (and an aborted stop, which
    // lifts the fence, gets it delivered).
    if (isFenced(this.#d.store, this.#d.identity)) return false;
    try {
      this.#d.notifier.deliver(notice);
      if (this.#rejection !== undefined) {
        this.#rejection = undefined;
        this.#d.logger.info("owner notices are accepted again");
      }
      return true;
    } catch (error) {
      // Once when rejections start (and again if the cause changes), not on every scan.
      const cause = describe(error);
      if (this.#rejection !== cause) {
        this.#rejection = cause;
        this.#d.logger.warn("owner notice was rejected; it is retried at the next scan", {
          error: cause,
        });
      }
      return false;
    }
  }

  // -- plumbing -------------------------------------------------------------------------------

  /** Runs `fn` in the background: a no-op after dispose, failures logged, never unhandled. */
  #guarded(fn: () => Promise<void>): Promise<void> {
    const guard = this.#guard;
    if (guard === undefined || guard.disposed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      guard.callback(async () => {
        try {
          await fn();
        } finally {
          resolve();
        }
      })();
      if (guard.disposed) resolve();
    });
  }
}

/** The agent's published running-task summary, when it has one. */
function tasksOf(state: AgentState): Pick<AgentStatus, "backgroundTasks"> {
  return state.backgroundTasks !== undefined ? { backgroundTasks: state.backgroundTasks } : {};
}

function withUsage(usage: UsageTotals | undefined): { usage?: UsageTotals } {
  return usage !== undefined ? { usage } : {};
}

/**
 * The shown rows, each attached to its nearest shown ancestor: a row whose parent is hidden hangs
 * under the parent's own nearest shown ancestor, or becomes a top-level row.
 */
function attachToShown(shown: readonly Agent[], all: readonly Agent[]): AgentViewRow[] {
  const parentOf = new Map(all.map((a) => [a.row.label, a.row.parentLabel]));
  const visible = new Set(shown.map((a) => a.row.label));
  return shown.map(({ row }) => {
    const seen = new Set([row.label]);
    let parent = row.parentLabel;
    while (parent !== undefined && !visible.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      parent = parentOf.get(parent);
    }
    const next = { ...row };
    if (parent !== undefined && visible.has(parent)) next.parentLabel = parent;
    else delete next.parentLabel;
    return next;
  });
}

/** Settled or exited: a finished agent's view is reused whole while its content signature holds. */
function isFinished(state: AgentState): boolean {
  return state.lifecycle === "settled" || state.lifecycle === "exited";
}

/**
 * Settled or exited with no active request: what settling would find (`already_settled`, or
 * `already_exited` with nothing to clear), so the periodic reconcile passes it by (#364). Only an
 * active request makes `settleDeadAgent` look at a finished agent's records (`unansweredRequestId`
 * takes the latest request only of a running lifecycle), and every writer that marks an agent
 * settled clears it. An exited state that still names one is a crash between the synthetic result
 * and the state write, or a stop that left it, which settling repairs. Other leftovers of an exited
 * state (a pending ask, approval or interrupt) are cleared only on an hc event's per-run reconcile.
 */
function finishedForGood(state: AgentState): boolean {
  return isFinished(state) && state.activeRequestId === undefined;
}

/**
 * A view that waits on a write that leaves the state alone: a result the owner has not marked
 * processed, or a record the child has not acknowledged (#211). Such a view is read again on every
 * reload, so the mark shows even when nothing names its mailbox.
 */
function inFlight(view: MailboxView): boolean {
  return view.facts.completionPending || view.facts.unacknowledged !== undefined;
}

function describe(error: unknown): string {
  if (isHcError(error)) return `${error.kind}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

// TODO(#41) P3: reminders are in memory, so a /reload re-announces an
// unresolved condition once; persisting them needs a store location the owner may write.
// TODO(#45) P3 (FM-30): progress is the last hc turn/working report or state
// write; growth of the session file needs a stat port.
