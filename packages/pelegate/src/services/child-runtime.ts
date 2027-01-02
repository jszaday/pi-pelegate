// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: managed-agent-runtime.ts rebuilt over the mailbox store, hc identity labels and the ChildSession port; supervisor, lead and project code removed; owner records injected through the shared sender envelope; interrupts, results and handoff selection reworked for typed outcomes.
//
// The child side of the delegation flow (design section 3 steps 4 to 7, amendment A8): verify
// identity, claim the assignment, validate the owner's bootstrap, inject owner-to-child records in
// sequence order with dedupe, write the result on settle, and serve the child's own tools.
//
// Decisions:
// - Single writer. After the claim only this service writes `state.json`. Every write re-reads the
//   file and carries over the fields it does not own (coreId and any later owner field).
// - An identity or claim failure writes nothing. The mailbox may belong to another live run
//   (inherited environment, a second pi in the same terminal), so a failed outcome there would
//   corrupt that run. Failures after the claim are written as a failed startup outcome.
// - A record is marked processed only after its injection returned (R4), and one the host queued
//   only once the host says the session has it (`ChildSession.sendUserMessage`). Injection comes first,
//   then the state write, then the mark, so a crash re-delivers (at-least-once) and never loses a
//   record. `injected` stops a retry inside this process from injecting twice.
// - Outcomes: `completed` (assistant text), `failed` (error, or no text), `interrupted` (the run
//   was aborted and not continued: a bare abort, or an interrupt whose continuation could not be
//   sent). An interrupt record normally continues the same assignment with its text instead.
// - A settle that carries an id is one the host keeps until its handling resolves (#453): when the
//   result is written, or when no result is to be written (held for this agent's own agents, a
//   question pending, a late turn reported as a message). The record written for it takes that id,
//   so a settle handed out again after a restart writes nothing twice.
// - A run that ended with an interrupt's text unsent keeps its settle unhandled until the text is
//   sent, a later run or a new request takes the run's place, or its own result is durable.
// - The launch turn (#367): when the session says its host starts the first turn itself
//   (`onLaunchTurn`), the first record to inject is held for that turn instead of sent, and nothing
//   else is delivered until the host has taken it and reported its run started. The record is
//   marked, and the state written, only once that run started, so a process that ends before
//   delivers it again. The host waiting with nothing to take is answered undefined when startup
//   ends without a delivery. A host that declines (it was busy, or another run started first)
//   closes the slot, and the held record is sent as usual; so is one the host does not take within
//   `launch.startupTimeoutMs`, and one whose run is not reported started within that bound after the
//   take (the host's agent refused it): a redelivery, never a loss.
// - `lastActivityAt` is refreshed while the pi session is not idle; ChildSession has no finer
//   activity signal. The pulse rewrites it only when the stored value is older than
//   `health.inactivityMs / health.activityRefreshDivisor`; every settle,
//   request and reply writes it with its own state change.

import { ranOnClaude } from "./shared/claude-child.ts";
import { resumeAdvice } from "../kinds/resume-advice.ts";
import { kindIndex, planDelivery, type DeliveryState, type KindIndex } from "../core/delivery.ts";
import { checkDepthConsistency } from "../core/depth.ts";
import { utf8Bytes } from "../core/bytes.ts";
import { canonicalResultRef, parseResultRef } from "../kinds/result-ref.ts";
import { KINDS } from "../kinds/registry.ts";
import type { AnyKindDef } from "../kinds/contract.ts";
import type {
  AckCode,
  AgentState,
  ApprovalAnswerRecord,
  AskRecord,
  Attachment,
  KindName,
  OwnerMessageRecord,
  RecordEnvelope,
  ResultBinding,
  ResultRecord,
  StartupEcho,
  StartupStage,
  StoredRecord,
} from "../ports/records.ts";
import type {
  ApprovalVerdict,
  PassedUpCall,
  PassUpOutcome,
  ToolApprovalGate,
  ToolCallToApprove,
} from "../ports/approval.ts";
import type { HcBackend } from "../ports/hc.ts";
import type {
  BackgroundTasks,
  ChildSession,
  KeptSettle,
  LaunchTurn,
  TimerHandle,
  Unsubscribe,
} from "../ports/runtime.ts";
import type {
  AgentView,
  AgentViewSnapshot,
  AskReceipt,
  ChildRuntimeService,
  ChildStartup,
  DelegationService,
  HandoffRequest,
  HandoffSelection,
  LocalActivity,
  NotifyReceipt,
  Outcome,
  OwnerMessageRequest,
} from "../ports/services.ts";
import type {
  EvidenceItem,
  EvidenceStore,
  MailboxId,
  MailboxStore,
  SessionReader,
} from "../ports/store.ts";
import { settingsFromSnapshot } from "../settings/resolve.ts";
import type { Settings } from "../settings/schema.ts";
import { isAbortError } from "./shared/abort.ts";
import { LABEL_RUN } from "./shared/hc-labels.ts";
import { LifecycleGuard } from "./shared/lifecycle-guard.ts";
import { fail, ok } from "./shared/outcome.ts";
import { traced } from "./shared/trace.ts";
import type { CommonDeps } from "./shared/deps.ts";
import { sameSummary, summarizeTasks } from "../kinds/background-tasks.ts";
import { backgroundNudge, noteRunningAgents, noteRunningTasks } from "./child-background.ts";
import { ToolApprovals } from "./child-approval.ts";
import { buildResult, failedTooLarge, type ResultDraft } from "./child-result.ts";
import {
  boundText,
  CONTEXT_RETIREMENT_INSTRUCTION,
  CONTEXT_RETIREMENT_REMINDER,
  cutToBytes,
  displayIdentity,
  injectedText,
  type OwnerToChildRecord,
} from "./child-text.ts";

/** Session entry written when the context is retired; the session reader looks for the same name. */
export const CONTEXT_RETIRED_ENTRY = "pelegate-agent-context-retired";

/** A hidden custom message: kept in the session, never shown, and part of the model's context. */
export interface HiddenMessage {
  customType: string;
  content: string;
  details: { sessionId: string };
}

/**
 * What the pi adapter offers the retirement policy (the policy lives here, the pi events in the
 * adapter). Every method is a thin mapping of one pi event or call:
 * - `onBeforeCompact`: pi's `session_before_compact` for threshold and overflow compactions; a
 *   `{ cancel: true }` return cancels the compaction.
 * - `onCompactFailed`: pi's `session_compact_failed`.
 * - `onContext`: pi's `context` event; a message the provider returns is appended to that request.
 * - `sendHidden`: a hidden message stored in the session, not triggering a turn.
 * - `guidanceVisible`: whether a hidden message of `customType` for `sessionId` is still in the
 *   session's visible history.
 */
export interface RetirementHost {
  onBeforeCompact(
    listener: (reason: "threshold" | "overflow", willRetry: boolean) => { cancel: true } | void,
  ): Unsubscribe;
  onCompactFailed(listener: (reason: "threshold" | "overflow") => void): Unsubscribe;
  onContext(provider: () => HiddenMessage | undefined): Unsubscribe;
  sendHidden(message: HiddenMessage): void;
  guidanceVisible(customType: string, sessionId: string): boolean;
}

const NOTICE_BACKOFF = 2; // pelegate-protocol: growth of the delay between failed notice writes
/** How to send a lost interrupt again. Read at any later time, by the owner of either harness. */
const RESEND =
  "with interrupt_agent while the request is open, or as a new request with resume_agent (delegate_agent for a Claude Code agent, which cannot be resumed) once it has ended";
const OWED_STATE_DIVISOR = 4; // pelegate-protocol: the owed outcome's share of state.json, the rest stays for the runtime
const JSON_ESCAPE_MAX_BYTES = 6; // pelegate-protocol: the longest JSON escape of one byte
const SELECTION_STATE_DIVISOR = 2; // pelegate-protocol: the handoff selection's share of state.json, the rest stays for the runtime

/** The mailbox record version this build reads and writes (ports/records.ts `RecordVersion`). */
const RECORD_VERSION = 1;

const OWNER_TO_CHILD: readonly KindName[] = [
  "request",
  "steer",
  "interrupt",
  "reply",
  "approvalAnswer",
];

/**
 * What the composition root passes. Beyond `CommonDeps`:
 * - `store`, `evidence`: the concrete mailbox and evidence stores. The store's `settings` getter
 *   should read `ChildRuntime.effectiveSettings()` so the bootstrap snapshot reaches it (A8).
 * - `hc`: only `get` is used, to read this terminal's labels.
 * - `session`: the child's pi session adapter.
 * - `expectedModel`: the model token the owner launched this child with (D5), read by the root
 *   from the launch contract; absent skips the assertion.
 * - `realCwd`: the canonical real path of the directory pi runs in, echoed in the ready outcome so
 *   the owner can verify it; absent or `undefined` leaves the directory unverified.
 * - `retirement`: pi's compaction and context events for the retirement policy (M2); absent
 *   disables retirement.
 * - `ownTools`: names of the tools this child can call, for its widget.
 * - `shouldDeferSettle`: true while this child has delegated work of its own that has not been
 *   delivered; the result is then held until the next settle.
 * - `backgroundTasks`: what still runs in this process (pi-bg). A turn that ends with tasks running
 *   gets one nudge per request; a result handed back with tasks running carries them. Absent means
 *   none.
 * - `runningDelegations`: labels of this child's own agents that are still working, read only when
 *   a request ends as interrupted; its result carries them. Absent means none.
 * - `sessions`: reads this child's own pi session file, so a retirement recorded before a /reload
 *   still refuses delegation (#51); absent, only a retirement this instance saw counts.
 * - `onSettings`: called with the effective settings once the bootstrap snapshot is applied.
 * - `kinds`: the kind registry (default `KINDS`).
 */
export interface ChildRuntimeDeps extends CommonDeps {
  store: MailboxStore;
  evidence: EvidenceStore;
  hc: Pick<HcBackend, "get">;
  session: ChildSession;
  expectedModel?: () => string | undefined;
  realCwd?: () => string | undefined;
  retirement?: RetirementHost;
  ownTools?: () => string[];
  shouldDeferSettle?: () => boolean;
  backgroundTasks?: BackgroundTasks;
  runningDelegations?: () => readonly string[];
  sessions?: Pick<SessionReader, "locate">;
  onSettings?: (settings: Settings) => void;
  /**
   * The owner withdrew this agent's run-scoped grant for `tool`; awaited before the record is done.
   * Returns the causes for agents below that may keep theirs.
   */
  onRevoked?: (tool: string) => Promise<readonly string[]>;
  kinds?: readonly AnyKindDef[];
}

const NO_BOOTSTRAP =
  "The mailbox has no bootstrap record, so there is nothing to start from; the owner may have withdrawn this launch.";
const NO_BOOTSTRAP_ACTION =
  "If it did, close this terminal; otherwise ask the owner to stop this agent and start it again.";

/** A startup refusal: the stage it belongs to, its cause and the action. */
class StartupFailure extends Error {
  readonly stage: StartupStage;
  readonly action: string;
  /** False when the mailbox may belong to another generation, whose outcome must stay intact. */
  readonly writeOutcome: boolean;
  constructor(stage: StartupStage, message: string, action: string, writeOutcome = true) {
    super(message);
    this.stage = stage;
    this.action = action;
    this.writeOutcome = writeOutcome;
  }
}

class ClaimOccupied extends Error {}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const errorCode = (error: unknown): string | undefined =>
  typeof (error as { code?: unknown } | undefined)?.code === "string"
    ? (error as { code: string }).code
    : undefined;

type StateKey = keyof AgentState;

/** Usage compares by value: the session returns a fresh object on every read. */
function sameUsage(a: AgentState["usage"], b: AgentState["usage"]): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite === b.cacheWrite &&
    a.cost === b.cost
  );
}

/** `state` without `keys` (a key set to undefined would fail the schema). */
function without(state: AgentState, ...keys: StateKey[]): AgentState {
  const copy: Record<string, unknown> = { ...state };
  for (const key of keys) delete copy[key];
  return copy as unknown as AgentState;
}

/**
 * `notice` together with one still owed, so that neither replaces the other. A text already owed is
 * not repeated, which bounds the result: the notices differ only in a few fixed sentences.
 */
function owedNotice(
  state: AgentState,
  notice: NonNullable<AgentState["interruptNotice"]>,
): NonNullable<AgentState["interruptNotice"]> {
  const owed = state.interruptNotice?.text;
  if (owed === undefined) return notice;
  return { ...notice, text: owed.includes(notice.text) ? owed : `${owed}\n\n${notice.text}` };
}

/** The text of one owner record, as it was handed to the session. */
interface SentText {
  /** The record it comes from: marked processed once the session has the text. */
  id: string;
  requestId: string;
  kind: OwnerToChildRecord["kind"];
  /** What the owner wrote, to name it in a message that it was lost. */
  said: string;
  /** What was sent, envelope included. */
  text: string;
  /** Removed, but the host cannot tell whether its model saw it: reported, never sent again. */
  unsure?: boolean;
}

interface PendingResult {
  draft: ResultDraft;
  record: ResultRecord;
  attempts: number;
  /** The result append landed; a retry only repeats the state write, never the append. */
  appended?: boolean;
  /** The turn the result was built from, for the message that replaces a refused one. */
  info: Parameters<Parameters<ChildSession["onSettled"]>[0]>[0];
  handoff: ResultBinding[];
  /** The request already had a result (#479), so this one was not stored. */
  superseded?: boolean;
  /** What the owner is then sent, written to the state with the close; null when nothing to say. */
  owed?: AgentState["owedOutcome"] | null;
  /** The attempts ran out and the state records that the result could not be written. */
  givenUp?: boolean;
  /** Resolves when this result needs no more writes; false when nothing on disk tells of it. */
  written: Deferred;
}

interface LiveInterrupt {
  recordId: string;
  requestId: string;
  /** The interrupts before `recordId` whose texts `text` also holds, oldest first. */
  earlier: string[];
  /** Every interrupt text not yet sent, oldest first, joined (#160). */
  text: string;
  /** The same as the owner wrote them, to name them should the text be lost. */
  said: string;
  attempts: number;
  /** The continuation text reached the session; it must never be sent again. */
  sent: boolean;
  /** Failed attempts to clear the pending marker after the send. */
  clearAttempts: number;
}

/**
 * The host's launch turn (#367), from `ChildSession.onLaunchTurn`:
 * - `open`: no record is held yet; `take` is set while the host waits for one;
 * - `held`: `record` waits for the host to take its text;
 * - `taken`: the host has the text. Nothing else is delivered, and `record` stays unmarked, until
 *   the host reports that text's run `started`: then `record` counts as injected, the pass writes
 *   its state and mark, and later records follow it (sent earlier, one could start a run of its own
 *   first). A host that hands the text back (`decline`), or no `started` by the time the session is
 *   idle after `launch.startupTimeoutMs`, sends `record` as usual instead, so a launch turn that
 *   never ran (pi refused it) costs a redelivery, never the record;
 * - `closed`: every record is injected with `sendUserMessage`.
 */
interface LaunchSlot {
  state: "open" | "held" | "taken" | "closed";
  record?: OwnerToChildRecord;
  text?: string;
  take?: (text: string | undefined) => void;
  /** Taken: the launch turn's own run started. */
  started?: boolean;
  timer?: TimerHandle;
}

interface Deferred {
  promise: Promise<boolean>;
  resolve(durable: boolean): void;
}

function deferred(): Deferred {
  let resolve!: Deferred["resolve"];
  const promise = new Promise<boolean>((r) => (resolve = r));
  return { promise, resolve };
}

/** The last run that ended by itself, whose result may still have to be handed back (#478). */
interface EndedRun {
  info: Parameters<Parameters<ChildSession["onSettled"]>[0]>[0];
  /** For a host that keeps the settle: the event's identity (#453). */
  kept: KeptSettle | undefined;
  /** Set where the kept settle waits on this run: resolves when it may be forgotten. */
  handled?: Deferred;
  /** Set once its settle was queued again, so that a wait for the interrupt does not repeat that. */
  settling?: boolean;
}

/** Whether a settle may be forgotten: at once, or when the write it waits for ends. */
interface SettleHandling {
  done: boolean | Promise<boolean>;
}

const HANDLED: SettleHandling = { done: true };

/** For a settle handed out again whose request was given up before its result was written. */
const UNANSWERED_TURN_PREFIX =
  "The agent took a turn for a request that was closed without a result (it could not be written). Its outcome:\n";

const CLOSED_TURN_PREFIX =
  "The agent took a turn for a request that is no longer open. Its outcome:\n";

const SUPERSEDED_PREFIX =
  "The request already had a result when the agent finished it (for example one written for an agent taken to have exited), so this is not its result. The agent's outcome:\n";

const LATE_TURN_PREFIX =
  "The agent took another turn after its result was handed back (for example when a background task it left running ended). Its outcome:\n";

export class ChildRuntime implements ChildRuntimeService, ToolApprovalGate {
  readonly view: AgentView;
  readonly #approvals: ToolApprovals;
  readonly #deps: ChildRuntimeDeps;
  readonly #guard: LifecycleGuard;
  readonly #kinds: KindIndex;
  readonly #mailbox: MailboxId;
  #settings: Settings;
  #missingToolsSent = false;
  #startPromise: Promise<ChildStartup> | undefined;
  #refusedStart: { message: string; action: string } | undefined;
  #release: (() => void) | undefined;
  #ready = false;
  #ticking = false;
  #tickAgain = false;
  /** Resolves when the pass in progress ends, so stop() can wait for its marks. */
  #tickDone: Promise<void> | undefined;
  #retryTimer: { cancel(): void } | undefined;
  /** The last pass failed and its retry is pending. False while a pass runs, so no wake is lost. */
  #backingOff = false;
  #chain: Promise<void> = Promise.resolve();
  #finishing = false;
  /** The request already nudged about running background tasks; one nudge per request. */
  #nudgedRequestId: string | undefined;
  #pending: PendingResult | undefined;
  #interrupt: LiveInterrupt | undefined;
  /** The dropped-interrupt notice this process wrote, should clearing it from the state fail. */
  #noticeWritten: string | undefined;
  #noticeSending: Promise<void> | undefined;
  /** The retry of an owed outcome that could not be written, with its growing delay. */
  #owedRetry: { delay: number; timer: TimerHandle } | undefined;
  /** The owed notice that last failed: warned about once, and tried again with a growing delay. */
  #noticeRetry: { text: string; delay: number; timer: TimerHandle } | undefined;
  /** Set while an interrupt's text is unsent, or its run's result is held (#478). */
  #endedRun: EndedRun | undefined;
  readonly #injected = new Set<string>();
  /** Records whose text the host holds in a queue an abort can empty: neither marked nor read again. */
  readonly #queued = new Set<string>();
  /** Queued records the session has now, to be marked by the next pass. */
  #taken: string[] = [];
  /**
   * Texts an abort removed from the queue, oldest first: they go along with a pending interrupt's
   * text, or the owner is told. Unmarked, so a restart delivers them again.
   */
  #dropped: SentText[] = [];
  /** Steers that arrived while the run of a pending interrupt was ending: they follow its text. */
  #behind: SentText[] = [];
  /** Telling the owner of `#dropped` failed; the next pass tries again. */
  #untold = false;
  readonly #processed = new Set<string>();
  /**
   * Done in this process, but the processed mark is not saved yet (#425); all go to one file, so
   * they fail and are retried together. They stay in `#processed`: nothing takes effect twice.
   */
  readonly #unmarked = new Set<string>();
  /** Why the last save failed; set while a retry of the owed marks is due. */
  #markError: unknown;
  readonly #retired = new Set<string>();
  readonly #listeners = new Set<() => void>();
  #askPending = false;
  /** Guidance bridged into the next request, and the sessions already guided in this run. */
  #pendingGuidance: HiddenMessage | undefined;
  #queuedGuidanceSession: string | undefined;
  #bridgedGuidanceSession: string | undefined;
  readonly #failures = new Map<string, number>();
  #launch: LaunchSlot | undefined;

  constructor(deps: ChildRuntimeDeps) {
    this.#deps = deps;
    this.#guard = new LifecycleGuard("child-runtime", deps.clock, deps.logger);
    this.#kinds = kindIndex(deps.kinds ?? KINDS);
    this.#settings = deps.settings;
    this.#mailbox = deps.identity.child?.mailbox ?? "";
    this.#approvals = new ToolApprovals(this.#approvalHost());
    this.view = {
      snapshot: () => this.#snapshot(),
      localActivity: () => this.#localActivity(),
      onChange: (listener) => {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
      },
    };
  }

  /** The settings in force: the owner's bootstrap snapshot once started, `ui.*` from the local overlay. */
  effectiveSettings(): Settings {
    return this.#settings;
  }

  /** Runs one delivery pass now; the mailbox watcher does the same on every change. */
  poll(): Promise<void> {
    return this.#tick();
  }

  /** Resolves when no settle is being processed. For tests and orderly shutdown. */
  async whenIdle(): Promise<void> {
    await this.#chain;
  }

  // -- tool approval (#235) -----------------------------------------------------------------

  /** Holds a gated tool call for the owner's decision (services/child-approval.ts). Never rejects. */
  hold(call: ToolCallToApprove, signal?: AbortSignal): Promise<ApprovalVerdict> {
    return this.#approvals.hold(call, signal);
  }

  /** Asks the owner about a descendant's call this agent may not approve alone (#403). Never rejects. */
  passUp(call: PassedUpCall, signal?: AbortSignal): Promise<PassUpOutcome> {
    return this.#approvals.passUp(call, signal);
  }

  /** The owner approved `tool` for the rest of this assignment. */
  granted(tool: string): boolean {
    return (this.#readState()?.approvalGrants ?? []).includes(tool);
  }

  /** Pelegate's own message to the owner about this agent, such as an expired approval. */
  async #tellOwner(text: string, requestId: string): Promise<void> {
    const { store, ids, session } = this.#deps;
    await store.append(this.#mailbox, "ownerMessage", {
      ...this.#envelope(ids.uuid()),
      kind: "ownerMessage",
      requestId,
      piSessionId: session.sessionId(),
      text: boundText(text, this.#settings.mailbox.payloadLimitBytes),
    });
  }

  /**
   * Tells the owner which of the definition's `piTools` this agent began without (#472). A notice,
   * not a failed start: pi lets an extension register a tool at any time, so none can be ruled out.
   * Sent once; a call with no active assignment to carry it sends nothing, and a later one does.
   */
  async reportMissingTools(names: readonly string[]): Promise<void> {
    if (names.length === 0 || this.#missingToolsSent) return;
    await this.#startPromise;
    const requestId = this.#ready ? this.#readState()?.activeRequestId : undefined;
    const list = names.map((name) => JSON.stringify(name)).join(", ");
    if (requestId === undefined || this.#guard.disposed || this.#missingToolsSent) return;
    this.#missingToolsSent = true;
    try {
      await this.#tellOwner(
        `I started my first turn without ${list}, which piTools in my definition names. Cause: pi had no tool of that name then, because the name is wrong, its extension does not load here, or the extension registers it later (an MCP server still connecting). Action: if the task needs it, check the name and the extension, then start the agent again.`,
        requestId,
      );
    } catch (error) {
      this.#missingToolsSent = false;
      throw error;
    }
  }

  /** What the approval service may do through this runtime, the single writer of state.json. */
  #approvalHost(): ConstructorParameters<typeof ToolApprovals>[0] {
    const deps = () => this.#deps;
    return {
      ready: () => this.#ready && !this.#guard.disposed,
      assignment: () => {
        const assignment = this.#assignment("approval");
        return assignment.ok ? assignment.value.activeRequestId : undefined;
      },
      grants: () => this.#readState()?.approvalGrants ?? [],
      settings: () => this.#settings,
      newId: () => deps().ids.uuid(),
      now: () => deps().clock.now(),
      setTimeout: (fn, delayMs) => this.#guard.setTimeout(fn, delayMs),
      appendRequest: async (request) => {
        await deps().store.append(this.#mailbox, "approvalRequest", {
          ...this.#envelope(request.id),
          kind: "approvalRequest",
          requestId: request.requestId,
          toolName: request.toolName,
          args: request.args,
          ...(request.onBehalfOf !== undefined ? { onBehalfOf: request.onBehalfOf } : {}),
          expiresAt: request.expiresAt,
        });
      },
      discardRequest: (id) => deps().store.delete(this.#mailbox, "approvalRequest", id),
      begin: (pending, requestId) => {
        this.#mutate((s) => {
          if (s.activeRequestId !== requestId)
            throw new Error("the assignment changed while the approval request was being written");
          return { ...s, pendingApproval: pending, lastActivityAt: deps().clock.now() };
        });
      },
      settle: (end) => {
        const now = deps().clock.now();
        this.#mutate((s) => {
          const next: AgentState = {
            ...(s.pendingApproval?.id === end.id ? without(s, "pendingApproval") : s),
            lastActivityAt: now,
            lastApproval: {
              id: end.id,
              tool: end.tool,
              outcome: end.outcome,
              at: now,
              ...(end.decidedBy !== undefined ? { decidedBy: end.decidedBy } : {}),
            },
          };
          if (end.grant !== undefined && !(s.approvalGrants ?? []).includes(end.grant))
            next.approvalGrants = [...(s.approvalGrants ?? []), end.grant];
          return next;
        });
      },
      revoke: (tool) => {
        this.#mutate((s) => {
          const grants = (s.approvalGrants ?? []).filter((granted) => granted !== tool);
          return grants.length > 0
            ? { ...s, approvalGrants: grants }
            : without(s, "approvalGrants");
        });
      },
      notifyOwner: (text, requestId) => this.#tellOwner(text, requestId),
      changed: () => this.#changed(),
      warn: (message, fields) => deps().logger.warn(message, fields),
    };
  }

  // -- start --------------------------------------------------------------------------------

  start(signal?: AbortSignal): Promise<ChildStartup> {
    if (this.#startPromise) return this.#startPromise;
    // TODO(#435): remove the launch turn once pi subscribes to the agent before binding extensions.
    // Registered before the first await, so a host that asks early finds it.
    const turn: LaunchTurn = {
      take: () => this.#launchText(),
      decline: () => this.#declineLaunch(),
      started: () => this.#launchStarted(),
    };
    if (this.#deps.session.onLaunchTurn?.(turn)) this.#launch = { state: "open" };
    this.#startPromise = traced(
      this.#deps,
      "child-runtime",
      "start",
      async () => {
        try {
          const startup = await this.#start(signal);
          if (startup.status === "failed") this.#refusedStart = startup;
          return startup;
        } finally {
          // Startup delivered nothing to the launch turn: a waiting host starts no turn.
          if (this.#launch?.state === "open") this.#closeLaunch();
        }
      },
      { label: this.#deps.identity.child?.label },
    );
    return this.#startPromise;
  }

  // -- launch turn (#367) ---------------------------------------------------------------------

  /** The host asks for its launch turn's text. Never rejects. */
  #launchText(): Promise<string | undefined> {
    const slot = this.#launch;
    if (slot?.state === "held") return Promise.resolve(this.#giveLaunch(slot));
    if (slot?.state !== "open" || slot.take) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      slot.take = resolve;
      // Startup normally decides first; this bounds a startup that hangs.
      slot.timer = this.#deps.clock.setTimeout(
        () => this.#closeLaunch(),
        this.#settings.launch.startupTimeoutMs,
      );
    });
  }

  /**
   * The first record to inject while the slot is open: handed to a waiting host, else held for it.
   * Returns false: the caller stops, and the record is marked by the pass after the host took it.
   */
  #holdForLaunch(slot: LaunchSlot, record: OwnerToChildRecord, text: string): false {
    slot.record = record;
    slot.text = text;
    slot.timer?.cancel();
    slot.timer = undefined;
    const take = slot.take;
    if (take) {
      take(this.#giveLaunch(slot));
      return false;
    }
    slot.state = "held";
    slot.timer = this.#guard.setTimeout(() => {
      if (slot.state !== "held") return;
      // The host never asked (another extension took its input, or it failed before): send as usual.
      this.#deps.logger.warn("child-runtime: the launch turn did not take the first record", {
        id: slot.record?.id,
      });
      this.#closeLaunch();
      return this.#tick();
    }, this.#settings.launch.startupTimeoutMs);
    return false;
  }

  /**
   * The host takes the held text. It counts as injected only once its run started, so a settle of
   * another run meanwhile is not taken for the assignment's (see #onSettled).
   */
  #giveLaunch(slot: LaunchSlot): string | undefined {
    const record = slot.record!;
    slot.state = "taken";
    slot.take = undefined;
    slot.timer?.cancel();
    this.#awaitLaunchRun(slot, record);
    return slot.text;
  }

  /**
   * A host that never reports the run is not waited for longer: once `launch.startupTimeoutMs` has
   * passed and the session is idle, the record is sent as usual. While the session is busy (the
   * launch turn's own run may be starting slowly, say compacting first) the wait is renewed, so a
   * run that started is not sent a second time.
   */
  #awaitLaunchRun(slot: LaunchSlot, record: OwnerToChildRecord): void {
    slot.timer = this.#guard.setTimeout(() => {
      if (slot.state !== "taken" || slot.started) return;
      let idle = true;
      try {
        idle = this.#deps.session.isIdle();
      } catch {
        idle = true;
      }
      if (!idle) return this.#awaitLaunchRun(slot, record);
      this.#deps.logger.warn("child-runtime: the launch turn's run was not reported started", {
        id: record.id,
      });
      this.#untake(slot);
      return this.#tick();
    }, this.#settings.launch.startupTimeoutMs);
  }

  /** The host reports the launch turn's run started: later records may follow it. */
  #launchStarted(): void {
    const slot = this.#launch;
    if (slot?.state !== "taken" || slot.started) return;
    slot.started = true;
    if (slot.record) this.#injected.add(slot.record.id);
    slot.timer?.cancel();
    slot.timer = undefined;
    void this.#tick();
  }

  /**
   * The host starts no launch turn after all: a held record, or a taken one whose run has not
   * started (the host hands it back), is sent as usual.
   */
  #declineLaunch(): void {
    const slot = this.#launch;
    if (slot?.state === "taken" && !slot.started) this.#untake(slot);
    else if (slot?.state === "open" || slot?.state === "held") this.#closeLaunch();
    else return;
    void this.#tick();
  }

  /** The taken text never ran: its record, still unmarked, is injected like any other. */
  #untake(slot: LaunchSlot): void {
    slot.record = undefined;
    slot.state = "closed";
    slot.timer?.cancel();
    slot.timer = undefined;
  }

  /** No launch turn from here on; a host still waiting starts none. */
  #closeLaunch(): void {
    const slot = this.#launch;
    // A taken slot is already in the session and closes on its own timer.
    if (!slot || slot.state === "closed" || slot.state === "taken") return;
    slot.timer?.cancel();
    slot.timer = undefined;
    const take = slot.take;
    slot.take = undefined;
    slot.state = "closed";
    take?.(undefined);
  }

  async #start(signal?: AbortSignal): Promise<ChildStartup> {
    const { identity, store, clock } = this.#deps;
    const contract = identity.child;
    // 1. Identity. Nothing is written until the claim is held (see the header).
    if (identity.role !== "child" || !contract)
      return this.#refuse(
        "This process was started without the pelegate child contract, so it cannot run an assignment.",
        "Start agents with delegate_agent or resume_agent (pi agents only) from their owner.",
      );
    const terminalId = identity.terminalId;
    if (!terminalId)
      return this.#refuse(
        "This agent is not running in a verified hc terminal (HC_TERMINAL_ID is missing or its socket is not the one in use), so its identity cannot be proven.",
        "Start agents with delegate_agent or resume_agent (pi agents only) from their owner while hc is running, and do not override HC_SOCKET for children.",
      );
    try {
      const terminal = await this.#deps.hc.get(terminalId, signal);
      if (!terminal)
        return this.#refuse(
          `hc has no terminal ${terminalId}, so this agent's identity cannot be proven.`,
          "Ask the owner to stop this agent and start it again; check that hc is the same core that launched it.",
        );
      const run = terminal.labels[LABEL_RUN];
      if (run !== contract.runId)
        return this.#refuse(
          `Terminal ${terminalId} carries ${LABEL_RUN}=${run ?? "(none)"} but this process was told run ${contract.runId}; the environment is stale or was inherited from another agent.`,
          "Do not run pelegate children by hand; start them with delegate_agent or resume_agent (pi agents only). This session continues as a plain pi session.",
        );
    } catch (error) {
      return this.#refuse(
        `hc could not confirm this agent's terminal: ${errorText(error)}`,
        "Check that hc is running (hc server status), then ask the owner to stop this agent and start it again.",
      );
    }
    if (signal?.aborted) return this.#refuse("Startup was aborted.", "Start the agent again.");

    // A withdrawn launch leaves no bootstrap: refuse before the claim, which would create the
    // mailbox again (#158).
    try {
      if (!store.readBootstrap(this.#mailbox))
        return this.#refuse(NO_BOOTSTRAP, NO_BOOTSTRAP_ACTION);
    } catch {
      // Unreadable: step 3 reports it.
    }

    // 2. Claim the assignment. A live holder means a second pi in the same terminal (R19a).
    try {
      this.#release = this.#claim();
    } catch (error) {
      if (error instanceof ClaimOccupied)
        return this.#refuse(
          `Another live process already holds the assignment of ${contract.label} (${errorText(error)}); this looks like a second pi started in the same terminal.`,
          "Close this pi, or stop the agent from its owner and start it again. The running agent and its mailbox were not touched.",
        );
      return this.#refuse(
        `The mailbox of ${contract.label} could not be claimed: ${errorText(error)}`,
        "Ask the owner to stop this agent and start it again.",
      );
    }

    let stage: StartupStage = "bootstrap";
    try {
      // 3. Bootstrap (R12, A8) and depth (R19).
      const bootstrap = this.#readBootstrap();
      const snapshot = settingsFromSnapshot(bootstrap.settings);
      if (snapshot.issues.length > 0) {
        stage = "settings";
        throw new StartupFailure(
          "settings",
          `The owner's settings snapshot is invalid: ${snapshot.issues
            .map((i) => i.message)
            .join(" ")}`,
          "Update pelegate in both sessions to the same version, then ask the owner to stop this agent and start it again.",
        );
      }
      this.#settings = { ...snapshot.settings, ui: this.#deps.settings.ui };
      this.#deps.onSettings?.(this.#settings);
      stage = "bootstrap";
      const depth = checkDepthConsistency(identity.depth, bootstrap.depth);
      if (!depth.ok)
        throw new StartupFailure(
          "bootstrap",
          `PELEGATE_DEPTH says ${identity.depth} but the owner's bootstrap says ${bootstrap.depth}; the bootstrap is authoritative.`,
          "Do not edit PELEGATE_DEPTH; ask the owner to stop this agent and start it again.",
        );
      // TODO(#30): P3. Herdsman also refused a reserved session that already
      // held conversation; ChildSession cannot list entries. Current behavior: only the id is checked.
      if (
        bootstrap.childSessionId !== undefined &&
        bootstrap.childSessionId !== this.#deps.session.sessionId()
      )
        throw new StartupFailure(
          "bootstrap",
          `The owner reserved pi session ${bootstrap.childSessionId} for this agent but this process runs session ${this.#deps.session.sessionId()}.`,
          "Ask the owner to stop this agent and start it again.",
        );
      stage = "definition";
      if (bootstrap.definition !== contract.definition)
        throw new StartupFailure(
          "definition",
          `The bootstrap names definition "${bootstrap.definition}" but PELEGATE_DEFINITION is "${contract.definition}".`,
          "Ask the owner to stop this agent and start it again.",
        );

      // 4. State written by the owner, then the D5 startup-model assertion.
      stage = "mailbox_state";
      const existing = store.readState(this.#mailbox);
      if (!existing)
        throw new StartupFailure(
          "mailbox_state",
          `The mailbox has no agent state for ${contract.label}; the owner writes it before launch.`,
          "Ask the owner to stop this agent and start it again.",
        );
      if (
        existing.runId !== contract.runId ||
        existing.label !== contract.label ||
        existing.ownerSessionId !== contract.ownerSessionId
      )
        throw new StartupFailure(
          "mailbox_state",
          `The mailbox state belongs to run ${existing.runId} (${existing.label}), not to ${contract.runId} (${contract.label}).`,
          "Ask the owner to stop this agent and start it again; the other run's records were left untouched.",
          false,
        );
      if (
        existing.lifecycle !== "starting" &&
        existing.piSessionId !== this.#deps.session.sessionId()
      )
        throw new StartupFailure(
          "mailbox_state",
          `The mailbox state records pi session ${existing.piSessionId} but this process runs session ${this.#deps.session.sessionId()}; the agent was started in another session.`,
          resumeAdvice(
            existing.childHarness === "claude",
            "Ask the owner to stop this agent and resume it from its session file; the existing records were left untouched.",
            "Ask the owner to stop this agent and start a new one; the existing records were left untouched.",
          ),
          false,
        );
      // TODO(#31): P3. The model is asserted only on the first start; herdsman
      // also re-checked it before the first task after a native reload. Current behavior: a
      // restart accepts whatever model pi selected.
      if (existing.lifecycle === "starting") {
        stage = "definition";
        this.#assertStartupModel();
        stage = "mailbox_state";
      }
      const model = this.#deps.session.model();
      const sessionFile = this.#deps.session.sessionFile();
      // A restart after the result append but before the state write landed (#112): the log already
      // answers the active request, so the settle is finished here instead of left pending, where a
      // later settle would append a second result.
      const answered =
        existing.activeRequestId !== undefined && this.#resultLogged(existing.activeRequestId)
          ? existing.activeRequestId
          : undefined;
      const notice = this.#droppedInterruptNotice(existing, existing.resultError !== undefined);
      this.#mutate((s) => {
        let next: AgentState = {
          ...s,
          terminalId,
          piSessionId: this.#deps.session.sessionId(),
          cwd: identity.cwd,
          depth: bootstrap.depth,
          definition: bootstrap.definition,
          ...(sessionFile !== undefined ? { piSessionFile: sessionFile } : {}),
          ...(model ? { model: model.id } : {}),
          ...(model?.thinking ? { thinking: model.thinking } : {}),
        };
        if (answered !== undefined && next.activeRequestId === answered)
          next = {
            ...without(
              next,
              "activeRequestId",
              "pendingAskId",
              "pendingInterrupt",
              "lastActivityAt",
              "resultError",
              "backgroundTasks",
            ),
            completedRequestId: answered,
            lifecycle: "settled",
          };
        // A write failed with attempts left and the settle that writes it is still queued (#453):
        // the request stays open for it.
        else if (next.resultError && next.activeRequestId && this.#settleWillRetry(next))
          next = without(next, "resultError");
        // A restart after the retry budget ran out: the request cannot be completed any more.
        else if (next.resultError && next.activeRequestId)
          next = {
            ...without(next, "activeRequestId", "pendingAskId", "pendingInterrupt"),
            ...(notice ? { interruptNotice: owedNotice(next, notice) } : {}),
            lifecycle: "settled",
          };
        else if (next.pendingInterrupt)
          // A restored marker is not authority to replace the run (herdsman); the owner may resend.
          next = {
            ...without(next, "pendingInterrupt"),
            ...(notice ? { interruptNotice: owedNotice(next, notice) } : {}),
          };
        // A call an earlier process held is gone with it: withdrawn, so a late answer is stale.
        if (next.pendingApproval)
          next = {
            ...without(next, "pendingApproval"),
            lastApproval: {
              id: next.pendingApproval.id,
              tool: next.pendingApproval.tool,
              outcome: "withdrawn",
              at: clock.now(),
            },
          };
        return next;
      });
      this.#askPending = this.#readState()?.pendingAskId !== undefined;
      if (answered !== undefined)
        this.#deps.logger.info("child-runtime: settle finished from the logged result", {
          requestId: answered,
        });

      // 5. Observers, then the first delivery.
      stage = "request_observer";
      if (signal?.aborted)
        throw new StartupFailure(stage, "Startup was aborted.", "Start the agent again.");
      this.#guard.own(
        this.#deps.session.onSettled((info, kept) =>
          this.#guard.disposed ? Promise.resolve(false) : this.#queueSettle(info, kept),
        ),
      );
      const beforeSettle = this.#deps.session.onBeforeSettle?.(() => {
        if (this.#guard.disposed) return undefined;
        try {
          return this.#nudgeBeforeSettle();
        } catch (error) {
          // A failed nudge must never block a settle: the result is handed back as is.
          this.#deps.logger.warn("child-runtime: the background-task nudge failed", {
            error: errorText(error),
          });
          return undefined;
        }
      });
      if (beforeSettle) this.#guard.own(beforeSettle);
      this.#guard.own(
        this.#deps.store.watch(
          this.#mailbox,
          // #414: a failed attempt's own state write also lands here; its retry keeps its pause.
          this.#guard.callback(() => (this.#backingOff ? undefined : this.#tick())),
        ),
      );
      this.#guard.setInterval(() => this.#pulse(), this.#settings.ui.presentationMinIntervalMs);
      const host = this.#deps.retirement;
      if (host) {
        this.#guard.own(
          host.onBeforeCompact((reason, willRetry) =>
            this.#onBeforeCompact(host, reason, willRetry),
          ),
        );
        this.#guard.own(host.onCompactFailed((reason) => this.#onCompactFailed(reason)));
        this.#guard.own(host.onContext(() => this.#guidanceForContext()));
      }
      const state = this.#readState();
      const requests = store.list(this.#mailbox, ["request"]);
      const next = requests.find((r) => !this.#isProcessed(r.record.id))?.record.id;
      const requestId =
        state?.activeRequestId ?? next ?? state?.completedRequestId ?? requests[0]?.record.id;
      if (!requestId)
        throw new StartupFailure(
          stage,
          "The mailbox holds no request record, so there is nothing to run.",
          "Ask the owner to stop this agent and delegate again.",
        );
      const startup = store.readStartup(this.#mailbox);
      if (!(startup?.status === "ready" && startup.runId === contract.runId))
        store.writeStartup(this.#mailbox, {
          version: RECORD_VERSION,
          runId: contract.runId,
          ownerSessionId: contract.ownerSessionId,
          scopeId: identity.scopeId,
          label: contract.label,
          at: clock.now(),
          status: "ready",
          echo: this.#startupEcho(model),
        });
      // The outcome is written before the first delivery: a failed write fails startup with no
      // request injected, so pi is never left running an orphaned request.
      this.#ready = true;
      await this.#tick();
      this.#changed();
      return { status: "ready", requestId };
    } catch (error) {
      const failure =
        error instanceof StartupFailure
          ? error
          : new StartupFailure(
              stage,
              `Startup failed at stage ${stage}: ${errorText(error)}`,
              "Ask the owner to stop this agent and start it again; if it repeats, report the message.",
            );
      this.#ready = false;
      this.#guard.dispose();
      if (failure.writeOutcome) this.#writeFailedStartup(failure);
      this.#releaseClaim();
      this.#changed();
      return { status: "failed", message: failure.message, action: failure.action };
    }
  }

  /**
   * The start drops an interrupt an earlier process had not finished and does not replay it (below),
   * so the owner is told (#468): this is the message, kept in the state until it is written. Not for
   * a record still unmarked, which is delivered again, unless marked ones had their texts with it.
   */
  #droppedInterruptNotice(
    state: AgentState,
    closing: boolean,
    why = "This agent restarted while your interrupt was pending.",
  ): AgentState["interruptNotice"] {
    const marker = state.pendingInterrupt;
    if (!marker) return undefined;
    try {
      // Nothing is delivered again for a request that is being closed, marked or not.
      const marked = (id: string) =>
        closing || this.#deps.store.isProcessed(this.#mailbox, "child", id);
      const redelivered = !marked(marker.recordId);
      const earlier = (marker.earlier ?? []).filter(marked);
      if (redelivered && earlier.length === 0) return undefined;
      // `settledAt` is written just before the send, so with it the send may have happened, and a
      // host that queues texts on disk (Claude Code) may still deliver it.
      const unsent = marker.settledAt === undefined;
      const fate = unsent ? "was not delivered" : "may not have been delivered";
      const lost = redelivered
        ? `The latest one is delivered again if the request is still open, but the text of each earlier one ${fate}.`
        : `Its text ${fate}.${earlier.length > 0 ? " The same holds for the earlier interrupts sent with it." : ""}`;
      // Read at any later time: the request may have ended by then.
      const action = unsent
        ? `It is not replayed. If it still applies, send it again: ${RESEND}.`
        : `It is not sent again, but a copy already handed to the session may still arrive: check with inspect_agent before you send it again, ${RESEND}.`;
      return {
        requestId: marker.requestId,
        text: `${why} ${lost} ${action}`,
      };
    } catch (error) {
      this.#deps.logger.warn(
        "child-runtime: whether an interrupt was dropped could not be read, so the owner is not told; send the interrupt again",
        { recordId: marker.recordId, error: errorText(error) },
      );
      return undefined;
    }
  }

  /**
   * Writes the owed notice. A failure leaves it in the state for the next pass or start and holds
   * nothing else up. A clear that fails after the write repeats the message at most once per process.
   */
  #sendInterruptNotice(notice: NonNullable<AgentState["interruptNotice"]>): Promise<void> {
    // A pass and a settle may both find it owed: it is written by one of them.
    return (this.#noticeSending ??= this.#writeNotice(notice).finally(
      () => (this.#noticeSending = undefined),
    ));
  }

  async #writeNotice(notice: NonNullable<AgentState["interruptNotice"]>): Promise<void> {
    const failed = this.#noticeRetry?.text === notice.text ? this.#noticeRetry : undefined;
    try {
      if (this.#noticeWritten !== notice.text) {
        await this.#tellOwner(notice.text, notice.requestId);
        this.#noticeWritten = notice.text;
      }
      // A notice added during the write is in the same field and still owed.
      let added = false;
      this.#mutate((s) => {
        added = s.interruptNotice !== undefined && s.interruptNotice.text !== notice.text;
        return added ? s : without(s, "interruptNotice");
      });
      // Only a clear that failed needs it: the same text may be owed again later.
      this.#noticeWritten = undefined;
      this.#noticeRetry?.timer.cancel();
      this.#noticeRetry = undefined;
      if (added) this.#scheduleRetry();
    } catch (error) {
      if (!failed)
        this.#deps.logger.warn(
          "child-runtime: the owner could not yet be told that an interrupt was dropped; it is tried again, or send the interrupt again",
          { requestId: notice.requestId, error: errorText(error) },
        );
      this.#retryNotice(notice.text, failed?.delay);
    }
  }

  /**
   * An idle child may see no other wake. The delay doubles up to the health scan's interval; a pass
   * that another wake starts still tries at once.
   */
  #retryNotice(text: string, last: number | undefined): void {
    const first = this.#settings.mailbox.childRetryMs;
    const delay =
      last === undefined
        ? first
        : Math.min(last * NOTICE_BACKOFF, Math.max(first, this.#settings.health.staleScanMs));
    this.#noticeRetry?.timer.cancel();
    this.#noticeRetry = { text, delay, timer: this.#guard.setTimeout(() => this.#tick(), delay) };
  }

  #refuse(message: string, action: string): ChildStartup {
    this.#deps.logger.warn("child-runtime: startup refused", { message, action });
    return { status: "failed", message, action };
  }

  /** Whether a failed result write of the active request has attempts and a queued settle left. */
  #settleWillRetry(state: AgentState): boolean {
    return (
      state.resultError!.attempts < this.#settings.mailbox.resultWriteMaxAttempts &&
      this.#deps.session.keptSettle?.(state.activeRequestId!) === true
    );
  }

  /** Whether an earlier handling of the settle `id` already wrote its record. Names only. */
  #settleLogged(id: string): boolean {
    return this.#deps.store
      .recordNames(this.#mailbox, ["result", "ownerMessage"])
      .some((name) => name.id === id);
  }

  /** Whether the mailbox already holds a result for `requestId`. Reads the results: not a hot path. */
  #resultLogged(requestId: string): boolean {
    return this.#deps.store
      .list(this.#mailbox, ["result"])
      .some((stored) => (stored.record as ResultRecord).requestId === requestId);
  }

  #claim(): () => void {
    try {
      return this.#deps.store.claim(this.#mailbox);
    } catch (error) {
      if (errorCode(error) === "MAILBOX_CLAIM_OCCUPIED") throw new ClaimOccupied(errorText(error));
      throw error;
    }
  }

  #releaseClaim(): void {
    const release = this.#release;
    this.#release = undefined;
    try {
      release?.();
    } catch (error) {
      this.#deps.logger.warn("child-runtime: releasing the claim failed", {
        error: errorText(error),
      });
    }
  }

  #readBootstrap() {
    const contract = this.#deps.identity.child!;
    let bootstrap;
    try {
      bootstrap = this.#deps.store.readBootstrap(this.#mailbox);
    } catch (error) {
      throw new StartupFailure(
        "bootstrap",
        `The owner's bootstrap record could not be read: ${errorText(error)}`,
        "If the record version or pelegate version differs from this build, update both sessions to the same pelegate; then ask the owner to stop this agent and start it again.",
      );
    }
    // Neither withdrawn case writes a failed outcome: no owner waits for this run, and after a
    // resume startup.json is the earlier run's.
    if (!bootstrap) throw new StartupFailure("bootstrap", NO_BOOTSTRAP, NO_BOOTSTRAP_ACTION, false);
    if ((bootstrap.version as number) !== RECORD_VERSION)
      throw new StartupFailure(
        "bootstrap",
        `The bootstrap record has version ${bootstrap.version} but this pelegate reads version ${RECORD_VERSION}.`,
        "Update pelegate in both sessions to the same version, then ask the owner to start the agent again.",
      );
    if (
      bootstrap.runId !== contract.runId ||
      bootstrap.ownerSessionId !== contract.ownerSessionId ||
      bootstrap.label !== contract.label ||
      bootstrap.scopeId !== this.#deps.identity.scopeId
    )
      throw new StartupFailure(
        "bootstrap",
        `The bootstrap record is for run ${bootstrap.runId} (${bootstrap.label}), not for run ${contract.runId} (${contract.label}); the owner may have withdrawn this launch.`,
        NO_BOOTSTRAP_ACTION,
        false,
      );
    if (bootstrap.pelegateVersion !== this.#deps.pelegateVersion)
      throw new StartupFailure(
        "bootstrap",
        `The owner runs pelegate ${bootstrap.pelegateVersion} but this agent runs ${this.#deps.pelegateVersion}.`,
        "Update pelegate in both sessions to the same version, then ask the owner to start the agent again.",
      );
    return bootstrap;
  }

  /** D5: the model pi selected at startup must be the one the owner launched with. */
  #assertStartupModel(): void {
    const expected = this.#deps.expectedModel?.();
    if (expected === undefined) return;
    const actual = this.#deps.session.model()?.id;
    if (actual === undefined || actual.toLowerCase() !== expected.toLowerCase())
      throw new StartupFailure(
        "definition",
        `The agent was launched to use model ${expected} but pi selected ${actual ?? "no model"}; pi's model list or settings differ from the owner's.`,
        "Ask the owner to stop this agent and start it again after fixing the model (check pi's model list in this environment).",
      );
  }

  /** What this process actually started with; the owner checks it against its request. */
  #startupEcho(model: { id: string } | undefined): StartupEcho {
    const cwd = this.#deps.realCwd?.();
    return {
      ...(model ? { model: model.id } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      sessionId: this.#deps.session.sessionId(),
    };
  }

  #writeFailedStartup(failure: StartupFailure): void {
    const { identity, store, clock } = this.#deps;
    const contract = identity.child!;
    try {
      store.writeStartup(this.#mailbox, {
        version: RECORD_VERSION,
        runId: contract.runId,
        ownerSessionId: contract.ownerSessionId,
        scopeId: identity.scopeId,
        label: contract.label,
        at: clock.now(),
        status: "failed",
        stage: failure.stage,
        error: boundText(
          `${failure.message} ${failure.action}`,
          this.#settings.mailbox.errorTextMaxBytes,
        ),
      });
    } catch (error) {
      this.#deps.logger.error("child-runtime: the failed startup outcome could not be written", {
        stage: failure.stage,
        error: errorText(error),
      });
    }
  }

  // -- stop ---------------------------------------------------------------------------------

  stop(): Promise<void> {
    return traced(this.#deps, "child-runtime", "stop", async () => {
      // A call held for the owner ends first (withdrawn, state cleared): nothing will answer it.
      this.#approvals.withdraw();
      this.#ready = false;
      // A host waiting for the launch turn starts none; a held record stays unmarked for the next start.
      this.#closeLaunch();
      // A settle already observed (pi reported it, the result is not yet written) finishes before
      // the guard goes, so a /reload right after a turn ends does not lose it (#32). In pi 1.10,
      // AgentSession.reload throws while isStreaming, and AgentSession._emitAgentSettled clears the
      // run flag just before it emits agent_settled, so a reload cannot start between a run's end
      // and its settle reaching this instance. Only one write attempt is waited for: a failed one
      // keeps resultError for the next start.
      // TODO(#168): the wait has no bound, so a write that never returns blocks stop().
      await this.#drainSettles();
      // A delivery pass in progress saves its processed mark first, so the next instance does not
      // inject that record again.
      await this.#tickDone;
      if (this.#taken.length > 0 && this.#readState()) await this.#markTaken();
      // The pulse no longer refreshes lastActivityAt every tick, so a working child hands the
      // newest value to the next instance. Best effort: a missing or foreign state is the
      // owner's to report, and a failed write only leaves the older, still bounded, value.
      try {
        this.#pulse(true);
      } catch (error) {
        this.#deps.logger.debug("child-runtime: the final activity refresh at stop failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.#guard.dispose();
      this.#retryTimer = undefined;
      this.#releaseClaim();
      this.#changed();
    });
  }

  /** Waits until no settle is queued or being handled, including ones queued meanwhile. */
  async #drainSettles(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.#chain;
      await seen;
    } while (seen !== this.#chain);
  }

  // -- state --------------------------------------------------------------------------------

  #readState(): AgentState | undefined {
    return this.#deps.store.readState(this.#mailbox);
  }

  /**
   * The state for the presentation pulse (#212): possibly cached, so an idle child does not parse
   * its state file every `ui.presentationMinIntervalMs`. The pulse only uses it to decide whether
   * to attempt a metadata write; the write itself (`#mutate`) re-reads the file fresh and checks
   * the run id, so a stale view can delay or add one idempotent write but never overwrite a newer
   * state. The fields it compares are ones this process writes itself (and its own writes drop the
   * cache entry). On NFS a state another host wrote is at most `mailbox.stateCacheMaxMs` late.
   */
  #readStateForPulse(): AgentState | undefined {
    return this.#deps.store.readState(this.#mailbox, { cached: true });
  }

  /** Re-reads the state, applies `update`, writes it. Throws when the state is gone or foreign. */
  #mutate(update: (state: AgentState) => AgentState): AgentState {
    const contract = this.#deps.identity.child!;
    const current = this.#readState();
    if (!current)
      throw new Error(
        `the agent state of ${contract.label} is missing from its mailbox; the owner may have removed it, so stop and restart the agent`,
      );
    if (current.runId !== contract.runId)
      throw new Error(
        `the mailbox state belongs to run ${current.runId}, not ${contract.runId}; stop and restart the agent`,
      );
    const raw: Record<string, unknown> = { ...update(current), updatedAt: this.#deps.clock.now() };
    for (const key of Object.keys(raw)) if (raw[key] === undefined) delete raw[key];
    const next = raw as unknown as AgentState;
    this.#deps.store.writeState(this.#mailbox, next);
    return next;
  }

  #metadata(): Pick<
    AgentState,
    "model" | "thinking" | "contextPercent" | "usage" | "backgroundTasks"
  > {
    const model = this.#deps.session.model();
    const percent = this.#deps.session.contextUsage()?.percent;
    // Cumulative usage of the session, published on the same pulse and settle as the rest.
    const usage = this.#deps.session.sessionUsage?.();
    const tasks = summarizeTasks(this.#deps.backgroundTasks?.running() ?? []);
    return {
      ...(model ? { model: model.id } : {}),
      ...(model?.thinking ? { thinking: model.thinking } : {}),
      ...(percent !== null && percent !== undefined ? { contextPercent: Math.round(percent) } : {}),
      ...(usage ? { usage } : {}),
      // Asked on every pulse, never cached: pi-bg answers only after its own session start, and
      // tasks come and go between pulses.
      ...(tasks ? { backgroundTasks: tasks } : {}),
    };
  }

  /**
   * How stale a stored `lastActivityAt` may get before the pulse rewrites it. It is read by the
   * inactivity check (flags a child idle for `health.inactivityMs`), the orphan-TTL check in
   * recovery (24 h, so insensitive) and the status tracker's max-merge into AgentStatus. The refresh
   * is checked once per pulse, so a stored value is at most this interval plus one pulse period old
   * (62 s at the defaults): the inactivity alert may fire that much early, and never for a child
   * active within `inactivityMs` minus that. A fraction of the threshold, so a small
   * `inactivityMs` keeps the error proportionate.
   */
  #activityRefreshMs(): number {
    const { activityRefreshDivisor, inactivityMs } = this.#settings.health;
    return Math.floor(inactivityMs / activityRefreshDivisor);
  }

  /** P5: model, thinking and context percent, plus liveness while working; only writes on change. */
  #pulse(force = false): void {
    const state = this.#readStateForPulse();
    if (!state || state.runId !== this.#deps.identity.child?.runId) return;
    const working = !this.#deps.session.isIdle();
    const meta = this.#metadata();
    const changed =
      !sameSummary(state.backgroundTasks, meta.backgroundTasks) ||
      (Object.keys(meta) as (keyof typeof meta)[]).some((k) =>
        k === "backgroundTasks"
          ? false
          : k === "usage"
            ? !sameUsage(state.usage, meta.usage)
            : state[k] !== meta[k],
      );
    const touch = working && state.activeRequestId !== undefined;
    // A write whose only news is a fresher `lastActivityAt` waits for the refresh interval; any
    // other change (and the first sign of work, which moves accepted to running) is immediate.
    const now = this.#deps.clock.now();
    const refresh =
      touch &&
      (force ||
        state.lifecycle === "accepted" ||
        state.lastActivityAt === undefined ||
        now - state.lastActivityAt >= this.#activityRefreshMs());
    if (!changed && !refresh) return;
    this.#mutate((s) => ({
      ...s,
      ...meta,
      // Absent from `meta` when nothing runs now: `#mutate` drops the key, clearing a stale summary.
      backgroundTasks: meta.backgroundTasks,
      ...(touch
        ? {
            lastActivityAt: now,
            ...(s.lifecycle === "accepted" ? { lifecycle: "running" as const } : {}),
          }
        : {}),
    }));
    this.#changed();
  }

  /** Retirement applies when it is on and an assignment is active. */
  #retirementApplies(): boolean {
    return (
      this.#settings.delegation.contextRetirement &&
      this.#readState()?.activeRequestId !== undefined
    );
  }

  /**
   * Context pressure on a child with an active assignment retires its session (M2, herdsman's
   * registerManagedAgentContextHandlers). The marker is written once. A threshold compaction is
   * cancelled, so the session keeps its history and the model is told to hand off; an overflow
   * compaction must run, so it is left alone and the guidance (or a reminder) follows. Guidance is
   * stored as a hidden message and also bridged into the next request, which may already be
   * assembled when the message arrives. A throw here is not wrapped by the lifecycle guard: pi's
   * ExtensionRunner.emit catches it and reports an extension error, and pi then compacts as usual.
   */
  #onBeforeCompact(
    host: RetirementHost,
    reason: "threshold" | "overflow",
    willRetry: boolean,
  ): { cancel: true } | undefined {
    if (this.#guard.disposed || !this.#retirementApplies()) return undefined;
    const sessionId = this.#deps.session.sessionId();
    if (!this.#retired.has(sessionId)) {
      this.#retired.add(sessionId);
      this.#deps.session.appendEntry(CONTEXT_RETIRED_ENTRY, { sessionId });
    }
    const guided = host.guidanceVisible(CONTEXT_RETIRED_ENTRY, sessionId);
    if (guided) this.#queuedGuidanceSession = undefined;
    const message = (content: string): HiddenMessage => ({
      customType: CONTEXT_RETIRED_ENTRY,
      content,
      details: { sessionId },
    });
    let sent: string | undefined;
    if (!guided) {
      if (this.#queuedGuidanceSession !== sessionId) sent = CONTEXT_RETIREMENT_INSTRUCTION;
    } else if (reason === "overflow") sent = CONTEXT_RETIREMENT_REMINDER;
    if (sent !== undefined) {
      host.sendHidden(message(sent));
      this.#queuedGuidanceSession = sessionId;
    }
    if (reason === "threshold") {
      if (!guided && this.#bridgedGuidanceSession !== sessionId && !this.#pendingGuidance)
        this.#pendingGuidance = message(CONTEXT_RETIREMENT_INSTRUCTION);
      return { cancel: true };
    }
    if (willRetry)
      this.#pendingGuidance = message(
        guided ? CONTEXT_RETIREMENT_REMINDER : CONTEXT_RETIREMENT_INSTRUCTION,
      );
    return undefined;
  }

  /**
   * `delegation` with `delegate` and `resume` refused after a refused start, and while this child's
   * context is retired and its assignment is active (#51, herdsman's tool_call block), so a retired
   * child hands off instead of starting new work. `stop` passes through: ending agents it already
   * started is still allowed.
   */
  gateDelegation(delegation: DelegationService): DelegationService {
    return {
      delegate: async (request, signal) =>
        this.#unstartedRefusal("delegate_agent") ??
        (await this.#retiredRefusal("delegate_agent", signal)) ??
        delegation.delegate(request, signal),
      resume: async (request, signal) =>
        this.#unstartedRefusal("resume_agent") ??
        (await this.#retiredRefusal("resume_agent", signal)) ??
        delegation.resume(request, signal),
      stop: (label, signal) => delegation.stop(label, signal),
    };
  }

  /** A refused start proved nothing about this process, so it may start no agents. */
  #unstartedRefusal(tool: string): Outcome<never> | undefined {
    const refused = this.#refusedStart;
    if (!refused) return undefined;
    return fail(
      "not_allowed",
      `pelegate refused this agent's startup, so it cannot use ${tool}. Cause: ${JSON.stringify(refused.message)}`,
      refused.action,
    );
  }

  async #retiredRefusal(tool: string, signal?: AbortSignal): Promise<Outcome<never> | undefined> {
    if (this.#guard.disposed || !this.#retirementApplies()) return undefined;
    const sessionId = this.#deps.session.sessionId();
    try {
      if (!(await this.#sessionRetired(sessionId, signal))) return undefined;
    } catch (error) {
      if (isAbortError(error)) return this.#abortedFailure();
      throw error;
    }
    return fail(
      "retired",
      `${tool} was refused: this agent's session ${sessionId} was retired after context pressure (delegation.contextRetirement is on), so it may not start new agents.`,
      "Finish the current work without new agents and end with a self-contained handoff as your final message; your owner can start a fresh agent from it.",
      { sessionId },
    );
  }

  /**
   * Retired in this instance, or by the marker in the session file (a /reload forgets the former).
   * A session file that cannot be read counts as not retired, with a warning: pi may not have
   * written it yet, and refusing every delegation on a read error would block a healthy child.
   */
  async #sessionRetired(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    if (this.#retired.has(sessionId)) return true;
    const path = this.#deps.session.sessionFile();
    if (!this.#deps.sessions || path === undefined) return false;
    try {
      const info = await this.#deps.sessions.locate({ path }, signal);
      if (!info?.retired || info.sessionId !== sessionId) return false;
    } catch (error) {
      if (isAbortError(error)) throw error;
      this.#deps.logger.warn("child-runtime: the session file could not be read for retirement", {
        error: errorText(error),
      });
      return false;
    }
    this.#retired.add(sessionId);
    return true;
  }

  #onCompactFailed(reason: "threshold" | "overflow"): void {
    if (reason === "overflow") this.#clearGuidance();
  }

  #clearGuidance(): void {
    this.#pendingGuidance = undefined;
    this.#queuedGuidanceSession = undefined;
    this.#bridgedGuidanceSession = undefined;
  }

  /** The pending guidance for the next request, consumed once, if retirement still applies. */
  #guidanceForContext(): HiddenMessage | undefined {
    const pending = this.#pendingGuidance;
    if (!pending) return undefined;
    this.#pendingGuidance = undefined;
    if (
      this.#guard.disposed ||
      !this.#retirementApplies() ||
      pending.details.sessionId !== this.#deps.session.sessionId()
    )
      return undefined;
    this.#bridgedGuidanceSession = pending.details.sessionId;
    return pending;
  }

  // -- delivery (the watcher) ---------------------------------------------------------------

  #scheduleRetry(): void {
    if (this.#retryTimer) return;
    this.#retryTimer = this.#guard.setTimeout(() => {
      this.#retryTimer = undefined;
      return this.#tick();
    }, this.#settings.mailbox.childRetryMs);
  }

  /**
   * One delivery pass. Re-entrant calls (including one that arrives while a mark is being saved)
   * are folded into one more pass, so a record is never delivered twice by overlapping passes.
   * Never rejects: a failure is logged and retried on the timer.
   */
  async #tick(): Promise<void> {
    if (!this.#ready || this.#guard.disposed) return;
    if (this.#ticking) {
      this.#tickAgain = true;
      return;
    }
    this.#ticking = true;
    this.#backingOff = false;
    let finished!: () => void;
    this.#tickDone = new Promise<void>((resolve) => (finished = resolve));
    // One attempt per tick: a mark that fails during this tick waits for the next one.
    let owed = this.#unmarked.size > 0;
    try {
      do {
        this.#tickAgain = false;
        try {
          await this.#pass();
        } finally {
          // Also after a failed pass: the record that fails now is not the one that is owed.
          if (owed && !this.#guard.disposed) {
            owed = false;
            await this.#saveOwedMarks();
            // A request may have waited for them.
            if (this.#unmarked.size === 0) this.#tickAgain = true;
          }
        }
      } while (this.#tickAgain && !this.#guard.disposed);
      if (this.#markError !== undefined) throw this.#markError;
    } catch (error) {
      // R4: nothing was marked for the failing record, so the next tick retries it. A broken logger
      // must not reject the pass (poll and start await it), nor cost the retry.
      try {
        this.#deps.logger.warn("child-runtime: delivery failed, retrying", {
          error: errorText(error),
        });
      } catch {}
      this.#backingOff = true;
      this.#scheduleRetry();
    } finally {
      this.#ticking = false;
      finished();
    }
  }

  async #pass(): Promise<void> {
    const { store, session } = this.#deps;
    const slot = this.#launch;
    // #367: nothing is delivered while the first record waits for the launch turn, or until the run
    // of its taken text started. Then that record's state and mark are written here, and the rest
    // follow.
    if (slot?.state === "held") return;
    if (slot?.state === "taken") {
      if (!slot.started) return;
      // Its record is now an injected request: the loop below writes its state and mark first.
      slot.record = undefined;
      slot.state = "closed";
    }
    const state = this.#readState();
    if (!state) return;
    if (state.interruptNotice) await this.#sendInterruptNotice(state.interruptNotice);
    if (state.owedOutcome) await this.#sendOwedOutcome(state.owedOutcome);
    await this.#markTaken();
    if (this.#untold) await this.#tellDropped(state);
    // Names only (#175): a directory listing per kind, no record file opened. A record already
    // marked processed (by this process or on disk) is never read again, so a pass costs the listing
    // plus the reads of what is new, not of every retained steer. There is no cursor, so a record
    // whose file appears with a lower sequence number than one already processed is still found.
    const records: StoredRecord[] = [];
    for (const name of store.recordNames(this.#mailbox, OWNER_TO_CHILD)) {
      if (this.#isProcessed(name.id) || this.#queued.has(name.id)) continue;
      if (this.#dropped.some((d) => d.id === name.id)) continue;
      const stored = name.read();
      if (stored) records.push(stored);
    }
    if (records.length === 0) return;
    const live: StoredRecord[] = [];
    const starting = state.lifecycle === "starting";
    for (const stored of records) {
      const id = stored.record.id;
      // A request whose text is already in the session (the launch turn took it, or its state write
      // failed after the injection): only its state and mark are left, whether or not pi is idle.
      if (stored.record.kind === "request" && this.#injected.has(id)) {
        try {
          await this.#deliver(stored.record as OwnerToChildRecord);
        } catch (error) {
          await this.#deliveryFailed(stored, error);
        }
        // The others are judged against the state it wrote.
        this.#tickAgain = true;
        return;
      }
      // Accepted before a restart, and its mark did not land: the state already names it. The owner's
      // initial state (lifecycle starting) also names the request it just appended, and that one still
      // has to be injected.
      if (
        stored.record.kind === "request" &&
        !starting &&
        (state.activeRequestId === id || state.completedRequestId === id)
      ) {
        await this.#mark(id);
        continue;
      }
      // Starting: the owner's state names the one request to run. An older request that was never
      // processed (the child died before claiming, or a rollback was incomplete) must not run first
      // and replace the active request.
      if (
        stored.record.kind === "request" &&
        starting &&
        state.activeRequestId !== undefined &&
        state.activeRequestId !== id
      ) {
        await this.#mark(id);
        continue;
      }
      live.push(stored);
    }
    if (live.length === 0) return;
    // #385: nothing is judged or delivered until the host takes messages again, an interrupt
    // included: there is no run to abort, or it has not started and is aborted once it has.
    if (this.#hostRefuses()) {
      this.#scheduleRetry();
      return;
    }
    const delivery: DeliveryState = {
      idle: session.isIdle(),
      completionPending:
        this.#pending !== undefined || this.#finishing || state.resultError !== undefined,
      ...(state.activeRequestId !== undefined && !starting
        ? { activeRequestId: state.activeRequestId }
        : {}),
      ...(state.pendingAskId !== undefined ? { pendingAskId: state.pendingAskId } : {}),
      ...(state.pendingApproval !== undefined
        ? { pendingApprovalId: state.pendingApproval.id }
        : {}),
    };
    const plan = planDelivery(live, "child", this.#kinds, delivery, new Set());
    for (const { stored, reason } of plan.dropped) {
      if (reason !== "stale") continue;
      await this.#refuseRecord(stored, state);
    }
    for (const { stored } of plan.deliver) {
      // A mark may wait on the store's lock; a stop that lands meanwhile ends the pass.
      if (this.#guard.disposed) return;
      if (this.#hostRefuses()) {
        this.#scheduleRetry();
        return;
      }
      // #425: a new assignment waits until every mark is saved. After a restart the state names only
      // the newest request, so an older one still unmarked could run again.
      if (stored.record.kind === "request" && this.#unmarked.size > 0) return;
      try {
        await this.#deliver(stored.record as OwnerToChildRecord | ApprovalAnswerRecord);
        this.#failures.delete(stored.record.id);
      } catch (error) {
        await this.#deliveryFailed(stored, error);
      }
      // The record just went to the launch turn: later ones follow once the slot moves on.
      if (this.#launch?.state === "held" || this.#launch?.state === "taken") return;
    }
  }

  #hostRefuses(): boolean {
    return this.#deps.session.canTakeMessage?.() === false;
  }

  /**
   * R4: a failed delivery is retried by the next tick. After `resultWriteMaxAttempts` consecutive
   * failures (reused: it bounds the same kind of write-and-retry loop) the record is refused in
   * `lastAck`, so the owner sees the cause, and no longer retried. A record whose text already
   * reached the session is never refused: it keeps retrying the bookkeeping.
   */
  async #deliveryFailed(stored: StoredRecord, error: unknown): Promise<void> {
    const id = stored.record.id;
    const count = (this.#failures.get(id) ?? 0) + 1;
    this.#failures.set(id, count);
    if (count < this.#settings.mailbox.resultWriteMaxAttempts || this.#injected.has(id))
      throw error;
    const message = boundText(
      `The ${stored.record.kind} record could not be delivered after ${count} attempts: ${errorText(error)}. It was dropped.`,
      this.#settings.mailbox.errorTextMaxBytes,
    );
    this.#deps.logger.error("child-runtime: delivery gave up", { id, error: errorText(error) });
    this.#mutate((s) => ({
      ...s,
      lastAck: this.#ack(id, false, "delivery", `${message} Send it again with the owner tools.`),
    }));
    await this.#mark(id);
    this.#failures.delete(id);
    this.#changed();
  }

  #isProcessed(id: string): boolean {
    if (this.#processed.has(id)) return true;
    if (!this.#deps.store.isProcessed(this.#mailbox, "child", id)) return false;
    this.#processed.add(id);
    return true;
  }

  /**
   * `id` is done: it took effect, or was refused. Never rejects: a mark that cannot be saved is owed,
   * so it neither repeats the record nor stops the ones after it (#425). While one is owed the next
   * are owed at once, so an interrupt does not wait for a save (say, on a busy lock) that would fail.
   */
  async #mark(id: string): Promise<void> {
    if (this.#unmarked.size > 0) this.#unmarked.add(id);
    else
      try {
        await this.#deps.store.markProcessed(this.#mailbox, "child", id);
      } catch (error) {
        this.#unmarked.add(id);
        this.#markError = error;
      }
    this.#processed.add(id);
    this.#injected.delete(id);
  }

  /** Saves the owed marks, oldest first. The first failure leaves the rest owed. Never rejects. */
  async #saveOwedMarks(): Promise<void> {
    this.#markError = undefined;
    try {
      // No state: the owner removed the mailbox (stop_agent), and a mark would recreate it as an
      // orphan; or one read missed it. So the marks stay owed, and the retry looks again: nothing
      // else would wake an idle child whose next request waits for them.
      if (!this.#readState()) return this.#scheduleRetry();
      for (const id of this.#unmarked) {
        await this.#deps.store.markProcessed(this.#mailbox, "child", id);
        this.#unmarked.delete(id);
        if (this.#guard.disposed) return;
      }
    } catch (error) {
      this.#markError = error;
    }
  }

  #ack(
    recordId: string,
    accepted: boolean,
    code?: AckCode,
    message?: string,
  ): NonNullable<AgentState["lastAck"]> {
    return {
      recordId,
      accepted,
      ...(code !== undefined ? { code } : {}),
      ...(message !== undefined ? { message } : {}),
      acknowledgedAt: this.#deps.clock.now(),
    };
  }

  /** The state fields for accepting a record of a kind that is delivered in sequence order. */
  #sequenced(recordId: string): Pick<AgentState, "lastAck" | "lastSequencedId"> {
    return { lastAck: this.#ack(recordId, true), lastSequencedId: recordId };
  }

  /** A record that refers to something that is no longer current: acknowledged as refused, then done. */
  async #refuseRecord(stored: StoredRecord, state: AgentState): Promise<void> {
    const id = stored.record.id;
    const idle = state.activeRequestId === undefined;
    const message =
      stored.record.kind === "approvalAnswer"
        ? this.#staleAnswerText(stored.record, state)
        : idle
          ? `The ${stored.record.kind} record arrived when ${this.#deps.identity.child!.label} had no active request, so it was not delivered. ${resumeAdvice(ranOnClaude(this.#deps.store, this.#mailbox, state), "Start a new request with delegate_agent or resume_agent.")}`
          : `The ${stored.record.kind} record refers to a request or question that is no longer current, so it was not delivered.`;
    this.#mutate((s) => ({
      ...s,
      lastAck: this.#ack(id, false, idle ? "idle" : "invalid", message),
    }));
    await this.#mark(id);
    this.#deps.logger.info("child-runtime: stale record refused", { id, kind: stored.record.kind });
  }

  /** Why an approval answer was not applied: the call it names is not held any more. */
  #staleAnswerText(record: ApprovalAnswerRecord, state: AgentState): string {
    if (record.decision === "revoke")
      return `The revoke for tool ${record.toolName ?? "(none)"} arrived for an assignment that is no longer current, so it was not applied.`;
    const last = state.lastApproval;
    const cause =
      last !== undefined && last.id === record.approvalId
        ? `that call already ended (${last.outcome}${last.decidedBy !== undefined ? ` by owner agent ${last.decidedBy}` : ""})`
        : "no call with that approval id is waiting";
    return `The ${record.decision} for approval ${record.approvalId ?? "(none)"} was not applied: ${cause}. A call settles once: the first answer, an expiry or an interrupt wins.`;
  }

  /**
   * Injects `record` once per process. Returns false when it was held for the launch turn (#367)
   * instead: the caller then writes no state and no mark, which the pass does once the host took it.
   */
  #inject(record: OwnerToChildRecord, mode: "prompt" | "steer"): boolean {
    if (this.#injected.has(record.id)) return true;
    const text = injectedText(record, this.#deps.identity.depth);
    // TODO(#435): the first record goes to the launch turn while pi's startup order needs it.
    const slot = this.#launch;
    if (slot?.state === "open") return this.#holdForLaunch(slot, record, text);
    const requestId = record.kind === "request" ? record.id : record.requestId;
    const item = { id: record.id, requestId, kind: record.kind };
    this.#send([{ ...item, said: record.text, text }], mode);
    this.#injected.add(record.id);
    return true;
  }

  /** Sends `items` as one message. A queued one leaves them unmarked until the host says more. */
  #send(items: readonly SentText[], mode: "prompt" | "steer"): void {
    const ids = items.map((item) => item.id);
    // Before the send, which may call `receipt` before it returns.
    for (const id of ids) this.#queued.add(id);
    const release = () => {
      for (const id of ids) this.#queued.delete(id);
    };
    let outcome: "queued" | void;
    try {
      outcome = this.#deps.session.sendUserMessage(
        items.map((item) => item.text).join("\n\n"),
        mode,
        ids.at(-1),
        (taken) => {
          if (this.#guard.disposed) return;
          release();
          if (taken) this.#taken.push(...ids);
          else if (taken === false) this.#dropped.push(...items);
          else this.#dropped.push(...items.map((item) => ({ ...item, unsure: true })));
          void this.#tick();
        },
      );
    } catch (error) {
      release();
      throw error;
    }
    if (outcome !== "queued") release();
  }

  /** Marks the queued records the session has now. */
  async #markTaken(): Promise<void> {
    for (const id of this.#taken.splice(0)) await this.#mark(id);
  }

  /**
   * `#giveUpDropped`, never rejecting: a failed write must not cost the settle that waits for it. The
   * texts are kept and a later pass tries again.
   */
  async #tellDropped(state: AgentState): Promise<void> {
    try {
      await this.#giveUpDropped(state);
      this.#untold = false;
    } catch (error) {
      this.#untold = true;
      this.#deps.logger.warn(
        "child-runtime: could not tell the owner of a removed message, check the mailbox directory; retrying",
        { error: errorText(error) },
      );
      this.#scheduleRetry();
    }
  }

  /**
   * Texts an abort removed from the queue that no pending interrupt will take along are lost: the
   * owner is told, as for a dropped interrupt (#468), and their records are done.
   */
  async #giveUpDropped(state: AgentState): Promise<void> {
    if (this.#dropped.length === 0) return;
    const live = this.#interrupt;
    const active = state.activeRequestId;
    const carrier =
      live && !live.sent
        ? live.requestId
        : active !== undefined && this.#unseenInterrupt(active, false)
          ? active
          : undefined;
    const lost = this.#dropped.filter((d) => d.unsure || d.requestId !== carrier);
    if (lost.length === 0) return;
    const named = (items: readonly SentText[]) =>
      boundText(
        items.map((d) => `${d.kind} "${d.said}"`).join("; "),
        this.#settings.mailbox.errorTextMaxBytes,
      );
    const removed = lost.filter((d) => !d.unsure);
    const unsure = lost.filter((d) => d.unsure);
    const parts: string[] = [];
    if (removed.length > 0)
      parts.push(
        `An aborted turn removed what you had sent from this agent's queue before its model saw it, so it was not delivered. If it still applies, send it again: ${RESEND}. Not delivered: ${named(removed)}`,
      );
    if (unsure.length > 0)
      parts.push(
        `A turn was aborted after another extension may have rewritten what you had sent, so it may not have been delivered; it was not sent again. If the agent has not acted on it, send it again: ${RESEND}. May not have been delivered: ${named(unsure)}`,
      );
    const notice = { requestId: lost.at(-1)!.requestId, text: parts.join("\n\n") };
    this.#mutate((s) => ({ ...s, interruptNotice: owedNotice(s, notice) }));
    this.#dropped = this.#dropped.filter((d) => !lost.includes(d));
    for (const { id } of lost) await this.#mark(id);
    const owed = this.#readState()?.interruptNotice;
    if (owed) await this.#sendInterruptNotice(owed);
  }

  async #deliver(record: OwnerToChildRecord | ApprovalAnswerRecord): Promise<void> {
    const now = this.#deps.clock.now();
    switch (record.kind) {
      case "approvalAnswer": {
        // Resolves the held call in this process; nothing is injected into the session (R2).
        const state = this.#readState();
        if (this.#approvals.answer(record) === "stale") {
          if (state) await this.#refuseRecord({ seq: 0, record }, state);
          this.#changed();
          return;
        }
        // After the agent's own grant is gone, or an approval being written now could miss it; before
        // the record is marked done, so a crash in between passes the revoke on again. An agent that
        // was missed is not tried again (unless telling the owner fails): later records would wait, and the others get it each time.
        if (record.decision === "revoke") {
          const missed = (await this.#deps.onRevoked?.(record.toolName!)) ?? [];
          if (missed.length > 0)
            await this.#tellOwner(
              `Attention: you withdrew ${record.toolName} from this agent, and its own grant is gone, but agents below it may still have one: the withdrawal could not be passed on (${missed.join("; ")}). Stop this agent, or those below it, if they must not go on.`,
              record.requestId,
            );
        }
        this.#mutate((s) => ({ ...s, lastActivityAt: now, lastAck: this.#ack(record.id, true) }));
        break;
      }
      case "request": {
        if (!this.#inject(record, "prompt")) return;
        this.#mutate((s) => ({
          ...without(
            s,
            "pendingAskId",
            "pendingInterrupt",
            "resultError",
            "approvalGrants",
            "handoffSelection",
          ),
          activeRequestId: record.id,
          lifecycle: "accepted",
          lastActivityAt: now,
          ...this.#sequenced(record.id),
        }));
        this.#askPending = false;
        this.#replaceEndedRun(undefined); // an earlier request's run is never this one's report
        break;
      }
      case "steer": {
        const live = this.#interrupt;
        // The aborted run would read it ahead of the interrupt's text: it goes after that text,
        // in the same message.
        if (live && !live.sent && this.#deps.session.aborting?.()) {
          const { id, requestId, text: said } = record;
          const text = injectedText(record, this.#deps.identity.depth);
          this.#behind.push({ id, requestId, kind: "steer", said, text });
          this.#queued.add(id);
        } else if (!this.#inject(record, "steer")) return;
        this.#mutate((s) => ({ ...s, lastActivityAt: now, ...this.#sequenced(record.id) }));
        break;
      }
      case "reply": {
        // TODO(#547): clearing the ask id here, before the host confirms the reply, means a reload
        // while the reply is queued refuses it as stale and drops it silently. Keep the ask id until
        // the host has taken the reply, like a steer's #queued/#taken.
        if (!this.#inject(record, "steer")) return;
        this.#mutate((s) => ({
          ...without(s, "pendingAskId"),
          lifecycle: "running",
          lastActivityAt: now,
          ...this.#sequenced(record.id),
        }));
        this.#askPending = false;
        break;
      }
      case "interrupt": {
        // An earlier one still waiting to be continued is marked done with this one in the same
        // pass, so its text goes along rather than being replaced (#160). Refusing this one
        // instead would turn away the newer correction.
        const waiting = this.#interrupt;
        const carried =
          waiting && !waiting.sent && waiting.requestId === record.requestId ? waiting : undefined;
        const earlier = carried ? [...carried.earlier, carried.recordId] : [];
        this.#mutate((s) => ({
          ...s,
          pendingInterrupt: {
            recordId: record.id,
            requestId: record.requestId,
            acceptedAt: now,
            ...(carried ? { earlier } : {}),
          },
          lastActivityAt: now,
          ...this.#sequenced(record.id),
        }));
        this.#interrupt = {
          recordId: record.id,
          requestId: record.requestId,
          earlier,
          text: (carried ? `${carried.text}\n\n` : "") + injectedText(record),
          said: (carried ? `${carried.said} / ` : "") + record.text,
          attempts: 0,
          sent: false,
          clearAttempts: 0,
        };
        await this.#mark(record.id);
        // The mark may have waited: a settle that arrived meanwhile has already continued (and
        // cleared) this interrupt, and aborting now would cancel the text it just sent.
        if (this.#interrupt?.recordId === record.id) this.#beginInterrupt();
        this.#changed();
        return;
      }
    }
    // Queued in the host: marked once the session has it (#send).
    if (!this.#queued.has(record.id)) await this.#mark(record.id);
    this.#changed();
  }

  // -- interrupt ----------------------------------------------------------------------------

  /** hc's Esc may already have aborted the run; otherwise abort it here and wait for the settle. */
  #beginInterrupt(): void {
    if (this.#deps.session.isIdle()) {
      this.#continueInterrupt();
      return;
    }
    // A call held for the owner ends with the interrupt: pi's abort reaches the hook too, and this
    // covers a host whose abort does not.
    this.#approvals.withdraw();
    try {
      this.#deps.session.abort();
    } catch (error) {
      this.#deps.logger.warn("child-runtime: abort failed; relying on the terminal interrupt", {
        error: errorText(error),
      });
    }
  }

  #continueInterrupt(): void {
    const live = this.#interrupt;
    if (!live) return;
    const now = this.#deps.clock.now();
    const max = this.#settings.mailbox.resultWriteMaxAttempts;
    if (!live.sent) {
      // #385: waiting is not a failed attempt.
      if (this.#hostRefuses()) {
        this.#guard.setTimeout(
          () => this.#continueInterrupt(),
          this.#settings.mailbox.childRetryMs,
        );
        return;
      }
      try {
        this.#mutate((s) =>
          s.pendingInterrupt?.recordId === live.recordId &&
          s.pendingInterrupt.settledAt === undefined
            ? { ...s, pendingInterrupt: { ...s.pendingInterrupt, settledAt: now } }
            : s,
        );
        // #367: the slot is open only during start, which closes it once its first pass ends, so
        // this send never overtakes a launch turn.
        // What the abort removed from the queue goes first, in the order it was sent.
        const carried = this.#dropped.filter((d) => !d.unsure && d.requestId === live.requestId);
        const { recordId: id, requestId, said, text } = live;
        const after = this.#behind.filter((d) => d.requestId === live.requestId);
        this.#send(
          [...carried, { id, requestId, kind: "interrupt", said, text }, ...after],
          "prompt",
        );
        this.#dropped = this.#dropped.filter((d) => !carried.includes(d));
        this.#behind = this.#behind.filter((d) => !after.includes(d));
        live.sent = true;
        this.#replaceEndedRun(undefined);
      } catch (error) {
        live.attempts++;
        if (live.attempts >= max) {
          // The run was cancelled and cannot be continued: report it instead of leaving it idle.
          this.#interrupt = undefined;
          this.#deps.logger.error("child-runtime: interrupt continuation failed", {
            error: errorText(error),
          });
          for (const item of this.#behind.splice(0)) {
            this.#queued.delete(item.id);
            this.#dropped.push(item);
          }
          const state = this.#readState();
          if (state) void this.#tellDropped(state);
          // Kept: a report that stays held is still the one to hand back should a later
          // interrupt fail too.
          if (this.#endedRun)
            this.#settleWithoutInterrupt(this.#endedRun, live.requestId, errorText(error));
          else this.#queueFinish({ aborted: true });
          return;
        }
        this.#guard.setTimeout(
          () => this.#continueInterrupt(),
          this.#settings.mailbox.childRetryMs,
        );
        return;
      }
    }
    // The text is in the session; only the bookkeeping is left, and it is best effort.
    try {
      this.#mutate((s) => ({
        ...without(s, "pendingInterrupt"),
        lifecycle: s.pendingAskId ? s.lifecycle : "running",
        lastActivityAt: this.#deps.clock.now(),
      }));
      this.#interrupt = undefined;
      this.#changed();
    } catch (error) {
      live.clearAttempts++;
      if (live.clearAttempts >= max) {
        this.#interrupt = undefined;
        this.#deps.logger.error("child-runtime: the interrupt marker could not be cleared", {
          error: errorText(error),
        });
        return;
      }
      this.#guard.setTimeout(() => this.#continueInterrupt(), this.#settings.mailbox.childRetryMs);
    }
  }

  // -- settle -------------------------------------------------------------------------------

  /** Puts `next` in the ended run's place, and with it ends the wait of that run's kept settle. */
  #replaceEndedRun(next: EndedRun | undefined): void {
    const last = this.#endedRun;
    // The same run again is its settle, handled again, finding an interrupt: still waiting.
    if (last && last.info !== next?.info) last.handled?.resolve(true);
    this.#endedRun = next;
  }

  /** Remembers a run that ended by itself until the interrupt's text is sent or given up. */
  #holdEndedRun(info: EndedRun["info"], kept: KeptSettle | undefined): SettleHandling {
    if (info.aborted) {
      this.#replaceEndedRun(undefined);
      return HANDLED;
    }
    const handled = kept ? deferred() : undefined;
    this.#replaceEndedRun({ info, kept, ...(handled ? { handled } : {}) });
    return handled ? { done: handled.promise } : HANDLED;
  }

  /** Handles the ended run's settle after all; its kept one is done with once that is durable. */
  #settleEndedRun(ended: EndedRun): void {
    ended.settling = true;
    void this.#queueSettle(ended.info, ended.kept).then((done) => ended.handled?.resolve(done));
  }

  /**
   * The interrupt was not delivered at once. Should it be dropped instead, nothing else would end
   * the wait of `ended`'s kept settle, which holds back every later one.
   */
  #awaitInterrupt(ended: EndedRun, requestId: string): void {
    this.#guard.setTimeout(() => {
      // Released, settled already, or a live text whose send or give-up takes care of it.
      if (this.#endedRun !== ended || ended.settling || this.#interrupt?.sent === false) return;
      if (this.#unseenInterrupt(requestId, false)) this.#awaitInterrupt(ended, requestId);
      else this.#settleEndedRun(ended);
    }, this.#settings.mailbox.childRetryMs);
  }

  /** Resolves as ports/runtime.ts `onSettled` says; the chain itself waits for one attempt only. */
  #queueSettle(
    info: Parameters<Parameters<ChildSession["onSettled"]>[0]>[0],
    kept: KeptSettle | undefined,
  ): Promise<boolean> {
    this.#clearGuidance();
    const handled = this.#chain
      .then(() => (this.#guard.disposed ? { done: false } : this.#onSettled(info, kept)))
      .catch((error: unknown): SettleHandling => {
        this.#deps.logger.error("child-runtime: settle handling failed", {
          error: errorText(error),
        });
        return { done: false };
      });
    this.#chain = handled.then(() => undefined);
    return handled.then((handling) => handling.done);
  }

  async #onSettled(
    info: Parameters<Parameters<ChildSession["onSettled"]>[0]>[0],
    kept: KeptSettle | undefined,
  ): Promise<SettleHandling> {
    const id = kept?.id;
    const state = this.#readState();
    if (!state) {
      this.#deps.logger.warn("child-runtime: the mailbox is gone, so the settle was not recorded");
      return HANDLED;
    }
    // Handed out again after a restart: its record is written, so it must not answer anything else.
    if (id !== undefined && this.#settleLogged(id)) return HANDLED;
    // Before anything this settle sends the owner, so that message comes first.
    if (this.#dropped.length > 0) await this.#tellDropped(state);
    try {
      this.#pulse();
    } catch (error) {
      this.#deps.logger.warn("child-runtime: metadata write failed", { error: errorText(error) });
    }
    // A turn that ended under another request than the open one never answers the open one.
    const earlier = kept?.requestId !== undefined && kept.requestId !== state.activeRequestId;
    if (
      !earlier &&
      state.lifecycle === "starting" &&
      state.activeRequestId !== undefined &&
      !this.#injected.has(state.activeRequestId)
    ) {
      // #367: a run before the first request reached the session (another extension's, which also
      // declines the launch turn) is not the assignment's; the request goes in once pi is idle.
      await this.#tick();
      return HANDLED;
    }
    if (earlier || !state.activeRequestId) {
      // A turn after the hand-back (pi-bg waking the child when a task it left running ends) has no
      // request to answer; the closed request gets no second result, so its text goes to the owner
      // as a message instead of being dropped (#55).
      const reported = await this.#reportLateTurn(info, state, kept);
      await this.#tick();
      return { done: reported };
    }
    if (this.#pending) {
      // A turn that can be handed out again waits for the result being written, then is a late one.
      if (id === undefined) return HANDLED;
      return {
        done: this.#pending.written.promise.then(() => this.#queueSettle(info, kept)),
      };
    }
    if (this.#finishing) return HANDLED;
    if (state.pendingAskId) {
      if (state.lifecycle !== "awaiting-owner")
        this.#mutate((s) => ({ ...s, lifecycle: "awaiting-owner" }));
      this.#changed();
      // A reply held while the session was busy can go in now.
      await this.#tick();
      return HANDLED;
    }
    const marker = state.pendingInterrupt;
    // #478: a run that ends normally with the text unsent has not been told yet either: the text is
    // the next turn, as a steer that waits at the end of a run is, and the result comes after it.
    const live = this.#interrupt;
    if (marker && live?.recordId === marker.recordId && (info.aborted || !live.sent)) {
      const handling = this.#holdEndedRun(info, kept);
      this.#continueInterrupt();
      return handling;
    }
    if (!marker) {
      // The run can end, hc's Esc included, before the watcher saw the record: process it now.
      if (this.#unseenInterrupt(state.activeRequestId, info.aborted)) {
        const handling = this.#holdEndedRun(info, kept);
        const ended = this.#endedRun;
        await this.#tick();
        if (ended?.handled) this.#awaitInterrupt(ended, state.activeRequestId);
        return handling;
      }
    }
    if (this.#deps.shouldDeferSettle?.()) {
      // #478: finished work that is held stays the report if a later interrupt cannot be sent. The
      // settle is done with, so that the later turn that ends the request is handed out (#453).
      this.#replaceEndedRun(info.aborted ? undefined : { info, kept });
      return HANDLED;
    }
    this.#interrupt = undefined;
    return this.#finish(info, state, id);
  }

  /** Whether an interrupt for `requestId` is in the mailbox that no pass has delivered yet. */
  #unseenInterrupt(requestId: string, aborted: boolean): boolean {
    try {
      return this.#deps.store
        .list(this.#mailbox, ["interrupt"])
        .some((s) => !this.#isProcessed(s.record.id) && s.record.requestId === requestId);
    } catch (error) {
      // An aborted run has no result to lose, and settling it would end a request still to continue.
      if (aborted) throw error;
      this.#deps.logger.warn(
        "child-runtime: the interrupts could not be read at the end of a run, so its result is handed back; an interrupt still waiting is refused, and the owner can start a new request",
        { requestId, error: errorText(error) },
      );
      return false;
    }
  }

  /**
   * The text of an interrupt could not be sent after a run that had ended by itself: that run's
   * result is handed back, as it would have been, and the owner is told the text is not in it.
   */
  #settleWithoutInterrupt(ended: EndedRun, requestId: string, cause: string): void {
    const notice = {
      requestId,
      text: boundText(
        `Your interrupt was not applied: its text could not be sent to this agent, and the result of the request is from the run without it. If it still applies, send it again: ${RESEND}. Cause: ${cause}`,
        this.#settings.mailbox.payloadLimitBytes,
      ),
    };
    try {
      this.#mutate((s) => ({
        ...without(s, "pendingInterrupt"),
        interruptNotice: owedNotice(s, notice),
      }));
    } catch (error) {
      this.#deps.logger.warn(
        "child-runtime: the owner could not be told that an interrupt was not applied; send it as a new request",
        { requestId, error: errorText(error) },
      );
    }
    // The notice first: an owner may close this agent as soon as it has the result.
    this.#chain = this.#chain
      .then(async () => {
        const owed = this.#readState()?.interruptNotice;
        if (owed) await this.#sendInterruptNotice(owed);
      })
      .catch((error: unknown) =>
        this.#deps.logger.error("child-runtime: finishing the request failed", {
          error: errorText(error),
        }),
      );
    this.#settleEndedRun(ended);
  }

  /**
   * Tells the owner what a turn concluded after the result was already written; no new record kind.
   * False when the message could not be written.
   */
  async #reportLateTurn(
    info: Parameters<Parameters<ChildSession["onSettled"]>[0]>[0],
    state: AgentState,
    kept: KeptSettle | undefined,
  ): Promise<boolean> {
    const requestId = kept?.requestId ?? state.completedRequestId;
    // A question pending under the open request says nothing about an earlier turn.
    const asking = state.activeRequestId === undefined && state.pendingAskId !== undefined;
    if (!requestId || asking || info.aborted) return true;
    try {
      const prefix = this.#latePrefix(requestId, kept);
      const message = await this.#composeOutcome(info, state.label, requestId, prefix);
      if (!message) return true;
      const record: OwnerMessageRecord = {
        ...this.#envelope(kept?.id ?? this.#deps.ids.uuid()),
        kind: "ownerMessage",
        requestId,
        piSessionId: this.#deps.session.sessionId(),
        ...message,
      };
      const written = await this.#append("ownerMessage", record);
      if (!written.ok)
        this.#deps.logger.error("child-runtime: a turn after the hand-back could not be reported", {
          requestId,
          error: written.error.message,
        });
      return written.ok;
    } catch (error) {
      this.#deps.logger.error("child-runtime: a turn after the hand-back could not be reported", {
        requestId,
        error: errorText(error),
      });
      return false;
    }
  }

  /** What introduces the message of a turn that ended with no request open. */
  #latePrefix(requestId: string, kept: KeptSettle | undefined): string {
    let logged: ResultRecord | undefined;
    try {
      logged = this.#deps.store
        .list(this.#mailbox, ["result"])
        .map((stored) => stored.record as ResultRecord)
        .find((result) => result.requestId === requestId);
    } catch (error) {
      this.#deps.logger.warn(
        "child-runtime: the results could not be read, so a late turn is sent without saying what became of its request; fix or remove the file the error names",
        { requestId, error: errorText(error) },
      );
      return CLOSED_TURN_PREFIX;
    }
    // Only an owner writes `exited`: the result is its stand-in, not one this agent handed back.
    if (logged?.outcome === "exited") return SUPERSEDED_PREFIX;
    // A host that repeats no settle only gets here after a hand-back.
    return kept === undefined || logged ? LATE_TURN_PREFIX : UNANSWERED_TURN_PREFIX;
  }

  /**
   * The text and attachments of a message carrying a turn's outcome, cut to `maxBytes` less the
   * prefix; undefined when there is nothing to say (aborted or empty, with no handoff).
   */
  async #composeOutcome(
    info: Parameters<Parameters<ChildSession["onSettled"]>[0]>[0],
    label: string,
    requestId: string,
    prefix: string,
    handoff: readonly ResultBinding[] = [],
    limit = Number.POSITIVE_INFINITY,
    evidence: Pick<EvidenceStore, "putText"> = this.#deps.evidence,
  ): Promise<{ text: string; attachments?: Attachment[] } | undefined> {
    // The prefix is added after the cut, so reserve it: the record must fit the payload limit and
    // the owner's injection cap, as a result's text does.
    const maxBytes =
      Math.min(
        this.#settings.mailbox.resultInjectMaxBytes,
        this.#settings.mailbox.payloadLimitBytes,
        limit,
      ) - new TextEncoder().encode(prefix).length;
    const draft = await buildResult({
      info,
      label,
      requestId,
      evidence,
      logger: this.#deps.logger,
      settings: this.#settings,
      handoff,
      maxBytes,
    });
    const said =
      draft.outcome === "completed"
        ? draft.text
        : draft.error?.code === "execution_error"
          ? draft.error.message
          : undefined;
    // A result carries its handoff only when completed; here it must not be dropped with the turn.
    const attachments =
      draft.outcome === "completed"
        ? draft.attachments
        : handoff.map((binding) => ({ type: "result" as const, binding }));
    const full = said || (handoff.length > 0 ? "The turn ended without text." : undefined);
    if (!full) return undefined;
    // The completed text is already cut (with its evidence notice); an error is only bounded by
    // mailbox.errorTextMaxBytes, so one final cut covers both.
    return {
      text: `${prefix}${cutToBytes(full, maxBytes).text}`,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  }

  /**
   * pi is about to settle the run. With tasks still running and this request not yet nudged, asks
   * for one more turn that tells the model to wait for, stop or knowingly leave them; the next
   * boundary settles, so a request is nudged once and never held for a long-lived task.
   */
  #nudgeBeforeSettle(): string | undefined {
    const tasks = this.#deps.backgroundTasks?.running() ?? [];
    if (tasks.length === 0) return undefined;
    const state = this.#readState();
    const requestId = state?.activeRequestId;
    if (!requestId || state.pendingAskId || this.#pending || this.#finishing) return undefined;
    // One nudge per request. The memory is per runtime instance, so a /reload mid-request can nudge
    // once more: acceptable, since it is still one extra turn and never an indefinite hold.
    if (this.#nudgedRequestId === requestId) return undefined;
    // A retired child is already out of context room; an extra turn would only add pressure.
    if (this.#retired.has(this.#deps.session.sessionId())) return undefined;
    // A child still waiting on its own delegations settles later; the nudge belongs to the real hand-back.
    if (this.#deps.shouldDeferSettle?.()) return undefined;
    this.#nudgedRequestId = requestId;
    const { runningTasks, runningTasksOmitted } = noteRunningTasks(
      tasks,
      this.#settings.mailbox.errorTextMaxBytes,
    );
    return backgroundNudge(runningTasks, runningTasksOmitted);
  }

  #queueFinish(info: { aborted: boolean }): void {
    this.#chain = this.#chain
      .then(() => {
        const state = this.#readState();
        if (this.#guard.disposed || !state?.activeRequestId || this.#pending || this.#finishing)
          return;
        return this.#finish(info, state).then(() => undefined);
      })
      .catch((error: unknown) =>
        this.#deps.logger.error("child-runtime: finishing the request failed", {
          error: errorText(error),
        }),
      );
  }

  async #finish(
    info: Parameters<Parameters<ChildSession["onSettled"]>[0]>[0],
    state: AgentState,
    id?: string,
  ): Promise<SettleHandling> {
    this.#finishing = true;
    const written = deferred();
    try {
      const requestId = state.activeRequestId!;
      const handoff =
        state.handoffSelection?.requestId === requestId ? state.handoffSelection.bindings : [];
      const draft = await buildResult({
        info,
        label: state.label,
        requestId,
        evidence: this.#deps.evidence,
        logger: this.#deps.logger,
        settings: this.#settings,
        handoff,
      });
      const now = this.#deps.clock.now();
      const tasks = this.#deps.backgroundTasks?.running() ?? [];
      const usage = info.contextUsage ?? this.#deps.session.contextUsage();
      const record: ResultRecord = {
        ...this.#envelope(id ?? this.#deps.ids.uuid()),
        kind: "result",
        requestId,
        piSessionId: this.#deps.session.sessionId(),
        outcome: draft.outcome,
        ...(draft.text !== undefined ? { text: draft.text } : {}),
        ...(draft.error ? { error: draft.error } : {}),
        ...(draft.attachments.length > 0 ? { attachments: draft.attachments } : {}),
        ...(usage ? { contextUsage: usage } : {}),
        ...(tasks.length > 0
          ? noteRunningTasks(tasks, this.#settings.mailbox.errorTextMaxBytes)
          : {}),
        ...(draft.outcome === "interrupted" ? this.#runningAgents() : {}),
        completedAt: now,
      };
      this.#pending = { draft, record, info, handoff, attempts: 0, written };
    } finally {
      this.#finishing = false;
    }
    await this.#flush();
    return { done: written.promise };
  }

  /** The child's own agents an interrupted result names; a failure to list them never loses it. */
  #runningAgents(): ReturnType<typeof noteRunningAgents> {
    try {
      return noteRunningAgents(
        this.#deps.runningDelegations?.() ?? [],
        this.#settings.mailbox.errorTextMaxBytes,
      );
    } catch (error) {
      this.#deps.logger.warn(
        "child-runtime: this agent's running agents could not be listed, so its interrupted result does not name them; check the mailbox files under the data root and look at the agent with inspect_agent",
        { error: errorText(error) },
      );
      return {};
    }
  }

  #recordResultError(pending: PendingResult, error: unknown, exhausted: boolean): void {
    const message = boundText(
      `Could not persist the agent result after ${pending.attempts} attempt(s): ${errorText(error)}`,
      this.#settings.mailbox.errorTextMaxBytes,
    );
    const record = {
      code: "write_failure" as const,
      message,
      requestId: pending.record.requestId,
      attempts: pending.attempts,
      failedAt: this.#deps.clock.now(),
    };
    try {
      const state = exhausted ? this.#readState() : undefined;
      const notice =
        state &&
        this.#droppedInterruptNotice(
          state,
          true,
          "The result of the request could not be saved while your interrupt was pending.",
        );
      this.#mutate((s) => ({
        ...(exhausted
          ? without(s, "activeRequestId", "pendingInterrupt", "pendingAskId", "lastActivityAt")
          : s),
        ...(exhausted ? { lifecycle: "settled" as const } : {}),
        ...(notice ? { interruptNotice: owedNotice(s, notice) } : {}),
        resultError: record,
      }));
      if (exhausted) pending.givenUp = true;
    } catch (stateError) {
      this.#deps.logger.error("child-runtime: the result write failure could not be recorded", {
        error: errorText(stateError),
      });
    }
  }

  /** An earlier attempt may have recorded resultError; the delivered result must not contradict it. */
  #clearResultError(): void {
    try {
      if (this.#readState()?.resultError !== undefined)
        this.#mutate((s) => without(s, "resultError"));
    } catch (error) {
      this.#deps.logger.warn("child-runtime: a stale resultError could not be cleared", {
        error: errorText(error),
      });
    }
  }

  /**
   * The result record landed but the state never recorded it, so the state still shows the request
   * as active. The state cannot carry the report, so tell the owner through an ownerMessage record.
   */
  async #reportStateLost(pending: PendingResult, error: unknown): Promise<void> {
    const cause = errorText(error);
    this.#deps.logger.error("child-runtime: the state write after the result append kept failing", {
      requestId: pending.record.requestId,
      attempts: pending.attempts,
      error: cause,
    });
    const record: OwnerMessageRecord = {
      ...this.#envelope(this.#deps.ids.uuid()),
      kind: "ownerMessage",
      requestId: pending.record.requestId,
      piSessionId: this.#deps.session.sessionId(),
      text: boundText(
        `The result for request ${pending.record.requestId} was delivered, but the agent state could not be updated after ${pending.attempts} attempt(s): ${cause}. The agent may keep showing as working; stop it and restart if you need to send more work.`,
        this.#settings.mailbox.errorTextMaxBytes,
      ),
    };
    const written = await this.#append("ownerMessage", record);
    if (!written.ok)
      this.#deps.logger.error("child-runtime: the state-loss notice could not be written", {
        error: written.error.message,
      });
  }

  /** One attempt to persist the pending result; reschedules itself within the attempt budget. */
  async #flush(): Promise<void> {
    const pending = this.#pending;
    if (!pending || this.#guard.disposed) return;
    let stage: "result" | "state" = "result";
    try {
      // Inside the try: a read that fails is a failed attempt, so the retry stays scheduled.
      if (!this.#readState()) {
        // The owner removed the mailbox (stop_agent); writing now would recreate it as an orphan.
        this.#deps.logger.warn(
          "child-runtime: the mailbox is gone, so the result was not written",
          {
            requestId: pending.record.requestId,
          },
        );
        this.#pending = undefined;
        pending.written.resolve(true);
        this.#changed();
        return;
      }
      if (!pending.appended) {
        const stored = await this.#deps.store.append(this.#mailbox, "result", pending.record);
        pending.appended = true;
        pending.superseded = stored.record.id !== pending.record.id;
      }
      if (pending.superseded && pending.owed === undefined) {
        this.#clearResultError();
        pending.owed = await this.#owedOutcome(pending);
      }
      stage = "state";
      this.#mutate((s) => ({
        ...without(
          s,
          "activeRequestId",
          "pendingInterrupt",
          "pendingAskId",
          "pendingApproval",
          "approvalGrants",
          "lastActivityAt",
          "resultError",
          "backgroundTasks",
          "handoffSelection",
        ),
        completedRequestId: pending.record.requestId,
        ...(pending.owed ? { owedOutcome: pending.owed } : {}),
        // An owner that answered the request for an exited agent marks it so: that stands.
        lifecycle: pending.superseded && s.lifecycle === "exited" ? "exited" : "settled",
        ...this.#metadata(),
      }));
    } catch (error) {
      if (
        stage === "result" &&
        errorCode(error) === "RECORD_TOO_LARGE" &&
        pending.record.outcome === "completed"
      ) {
        pending.record = failedTooLarge(pending.record, errorText(error), this.#settings);
        pending.attempts = 0;
        await this.#flush();
        return;
      }
      pending.attempts++;
      const max = this.#settings.mailbox.resultWriteMaxAttempts;
      const exhausted = pending.attempts >= max;
      if (pending.appended) {
        // The owner already has the result. Recording resultError would claim it was lost, and a
        // retried append would duplicate it, so only the state write is retried.
        this.#clearResultError();
        if (exhausted) {
          await this.#reportStateLost(pending, error);
          // No state to keep it in: one attempt is all there is.
          if (pending.owed) await this.#sendOwedOutcome(pending.owed);
        }
      } else {
        this.#recordResultError(pending, error, exhausted);
      }
      this.#deps.logger.warn("child-runtime: result write failed", {
        attempts: pending.attempts,
        max,
      });
      if (!exhausted) {
        this.#guard.setTimeout(() => this.#flush(), this.#settings.mailbox.childRetryMs);
        return;
      }
    }
    this.#pending = undefined;
    pending.written.resolve(pending.appended === true || pending.givenUp === true);
    this.#changed();
    await this.#tick();
  }

  /**
   * What the owner is sent for a result that was refused because its request already had one
   * (#479); null when there is nothing to say.
   */
  async #owedOutcome(pending: PendingResult): Promise<AgentState["owedOutcome"] | null> {
    const { requestId, id, label } = pending.record;
    const share = Math.floor(this.#settings.mailbox.stateLimitBytes / OWED_STATE_DIVISOR);
    // The full text is stored as evidence once, however often it is cut; the refused result's own
    // copy serves if it made one.
    const own = pending.draft.attachments.find((a) => a.type === "file");
    let item: EvidenceItem | undefined = own && {
      id: own.evidenceId,
      name: own.name,
      sha256: own.sha256,
      bytes: own.bytes,
      createdAt: pending.record.createdAt,
    };
    const evidence = {
      putText: async (name: string, content: string) =>
        (item ??= await this.#deps.evidence.putText(name, content)),
    };
    const compose = (limit: number) =>
      this.#composeOutcome(
        pending.info,
        label,
        requestId,
        SUPERSEDED_PREFIX,
        pending.handoff,
        limit,
        evidence,
      );
    const escaped = (text: string) => utf8Bytes(JSON.stringify(text));
    let message = await compose(share);
    // state.json holds the text JSON-escaped, up to six bytes for one of a control character.
    if (message && escaped(message.text) > share)
      message = await compose(Math.floor((share * share) / escaped(message.text)));
    // Unevenly escaped text can still be over: cut for the worst case then.
    if (message && escaped(message.text) > share) {
      const prefix = escaped(SUPERSEDED_PREFIX);
      message = await compose(
        utf8Bytes(SUPERSEDED_PREFIX) + Math.floor((share - prefix) / JSON_ESCAPE_MAX_BYTES),
      );
    }
    return message ? { id, requestId, ...message } : null;
  }

  /**
   * Writes the owed outcome and clears it. A failure leaves it in the state, to be tried again
   * after a growing delay and at the next start; its id keeps a repeat from writing it twice.
   */
  async #sendOwedOutcome(owed: NonNullable<AgentState["owedOutcome"]>): Promise<void> {
    try {
      await this.#deps.store.append(this.#mailbox, "ownerMessage", {
        ...this.#envelope(owed.id),
        kind: "ownerMessage",
        piSessionId: this.#deps.session.sessionId(),
        requestId: owed.requestId,
        text: owed.text,
        ...(owed.attachments ? { attachments: owed.attachments } : {}),
      });
      this.#mutate((s) => (s.owedOutcome?.id === owed.id ? without(s, "owedOutcome") : s));
      this.#owedRetry?.timer.cancel();
      this.#owedRetry = undefined;
    } catch (error) {
      const last = this.#owedRetry?.delay;
      if (last === undefined)
        this.#deps.logger.error(
          "child-runtime: the request already had a result and this agent's own outcome could not yet be sent to the owner; it is tried again, or read it in this agent's session",
          { requestId: owed.requestId, error: errorText(error) },
        );
      const first = this.#settings.mailbox.childRetryMs;
      const delay =
        last === undefined
          ? first
          : Math.min(last * NOTICE_BACKOFF, Math.max(first, this.#settings.health.staleScanMs));
      this.#owedRetry?.timer.cancel();
      this.#owedRetry = { delay, timer: this.#guard.setTimeout(() => this.#tick(), delay) };
    }
  }

  // -- child tools --------------------------------------------------------------------------

  #envelope(id: string): RecordEnvelope {
    const { identity, clock } = this.#deps;
    const contract = identity.child!;
    return {
      version: RECORD_VERSION,
      id,
      runId: contract.runId,
      ownerSessionId: contract.ownerSessionId,
      scopeId: identity.scopeId,
      label: contract.label,
      ...(identity.terminalId !== undefined ? { terminalId: identity.terminalId } : {}),
      createdAt: clock.now(),
    };
  }

  /** The active, unsettled assignment a tool call applies to, or the reason there is none. */
  #assignment(tool: string): Outcome<AgentState> {
    const state = this.#ready ? this.#readState() : undefined;
    if (!state)
      return fail(
        "not_live",
        `${tool} was called before this agent finished starting, or after its runtime stopped.`,
        "Wait for the assignment to start; if this repeats, ask the owner to restart the agent.",
      );
    if (!state.activeRequestId || this.#pending || state.resultError)
      return fail(
        "not_live",
        `${tool} needs an active assignment, but this agent has none (it is settling or already settled).`,
        "Answer in your final message instead; the owner receives it as your result.",
      );
    return ok(state);
  }

  async #attachments(
    files: readonly string[] | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Outcome<Attachment[]>> {
    const out: Attachment[] = [];
    for (const file of files ?? []) {
      signal?.throwIfAborted();
      if (file.startsWith("result:")) {
        const binding = this.#bindResult(file);
        if (!binding.ok) return binding;
        out.push({ type: "result", binding: binding.value });
        continue;
      }
      try {
        const item = await this.#deps.evidence.snapshotFile(file, signal);
        out.push({
          type: "file",
          evidenceId: item.id,
          name: item.name,
          sha256: item.sha256,
          bytes: item.bytes,
        });
      } catch (error) {
        if (isAbortError(error)) throw error;
        return fail(
          "invalid_request",
          `The file ${JSON.stringify(file)} cannot be attached: ${errorText(error)}`,
          "Pass an existing regular file within the size limit, or an exact result:<label>#<n> ref, or leave it out.",
          { file },
        );
      }
    }
    return ok(out);
  }

  #bindResult(ref: string): Outcome<ResultBinding> {
    const parsed = parseResultRef(ref);
    if (!parsed)
      return fail(
        "invalid_request",
        `${JSON.stringify(ref)} is not an exact result ref.`,
        "Use the form result:<label>#<n> exactly as the owner or a result gave it.",
        { ref },
      );
    const { store, identity } = this.#deps;
    const found = store
      .list(store.locate(identity.scopeId, parsed.label), ["result"], {
        afterSeq: parsed.index - 1,
      })
      .find((stored) => stored.seq === parsed.index);
    if (!found)
      return fail(
        "not_found",
        `No stored result ${ref} exists in this scope.`,
        "Use a ref from a result the owner forwarded to you, or leave it out.",
        { ref },
      );
    return ok({ ref, canonicalRef: canonicalResultRef(identity.scopeId, parsed.label, found.seq) });
  }

  #stopped(tool: string): Outcome<never> {
    return fail(
      "not_live",
      `The agent runtime stopped while ${tool} was preparing its message, so nothing was written.`,
      "The agent is shutting down or reloading; send it again after the agent restarts.",
    );
  }

  #abortedFailure(): Outcome<never> {
    return fail(
      "aborted",
      "The call was aborted before anything was written.",
      "Call it again if it is still needed.",
    );
  }

  #bodyCheck(text: string, tool: string): Outcome<never> | undefined {
    if (!text.trim())
      return fail("invalid_request", `${tool} needs non-empty text.`, "Write the text to send.");
    const limit = this.#settings.mailbox.payloadLimitBytes;
    const actual = utf8Bytes(text);
    if (actual > limit)
      return fail(
        "too_large",
        `The text is ${actual} bytes; the limit is ${limit} bytes.`,
        "Shorten it, or put the detail in a file and pass it in files.",
        { limit, actual },
      );
    return undefined;
  }

  awaitOwner(request: OwnerMessageRequest, signal?: AbortSignal): Promise<Outcome<AskReceipt>> {
    return traced(this.#deps, "child-runtime", "awaitOwner", async () => {
      let reserved = false;
      let kept = false;
      try {
        const bad = this.#bodyCheck(request.text, "await_owner");
        if (bad) return bad;
        const assignment = this.#assignment("await_owner");
        if (!assignment.ok) return assignment;
        if (assignment.value.pendingAskId || this.#askPending)
          return fail(
            "ask_pending",
            "A question to the owner is already waiting for its reply.",
            "Wait for the reply; it resumes this assignment automatically.",
          );
        // Reserved before the first await so a concurrent call is refused, not written beside it.
        this.#askPending = true;
        reserved = true;
        signal?.throwIfAborted();
        const attachments = await this.#attachments(request.files, signal);
        if (!attachments.ok) return attachments;
        signal?.throwIfAborted();
        if (this.#guard.disposed) return this.#stopped("await_owner");
        const askId = this.#deps.ids.uuid();
        const requestId = assignment.value.activeRequestId!;
        const record: AskRecord = {
          ...this.#envelope(askId),
          kind: "ask",
          requestId,
          piSessionId: this.#deps.session.sessionId(),
          question: request.text,
          ...(attachments.value.length > 0 ? { attachments: attachments.value } : {}),
        };
        const written = await this.#append("ask", record);
        if (!written.ok) return written;
        try {
          this.#mutate((s) => {
            if (s.activeRequestId !== requestId || s.pendingAskId)
              throw new Error("the assignment changed while the question was being written");
            return {
              ...s,
              pendingAskId: askId,
              lifecycle: "awaiting-owner",
              lastActivityAt: this.#deps.clock.now(),
            };
          });
        } catch (error) {
          this.#deps.store.delete(this.#mailbox, "ask", askId);
          return fail(
            "io",
            `The question was written but the agent state could not record it: ${errorText(error)}`,
            "Retry await_owner; if it repeats, ask the owner to restart the agent.",
          );
        }
        kept = true;
        this.#changed();
        return ok({ askId, requestId });
      } catch (error) {
        if (isAbortError(error)) return this.#abortedFailure();
        throw error;
      } finally {
        if (reserved && !kept) this.#askPending = false;
      }
    });
  }

  notifyOwner(request: OwnerMessageRequest, signal?: AbortSignal): Promise<Outcome<NotifyReceipt>> {
    return traced(this.#deps, "child-runtime", "notifyOwner", async () => {
      try {
        const bad = this.#bodyCheck(request.text, "notify_owner");
        if (bad) return bad;
        const assignment = this.#assignment("notify_owner");
        if (!assignment.ok) return assignment;
        signal?.throwIfAborted();
        const attachments = await this.#attachments(request.files, signal);
        if (!attachments.ok) return attachments;
        signal?.throwIfAborted();
        if (this.#guard.disposed) return this.#stopped("notify_owner");
        // TODO(#34): P3. Herdsman refused an eighth undelivered notice; here the
        // owner-side coalescer bounds delivery and a child may write any number.
        const messageId = this.#deps.ids.uuid();
        const requestId = assignment.value.activeRequestId!;
        const record: OwnerMessageRecord = {
          ...this.#envelope(messageId),
          kind: "ownerMessage",
          requestId,
          piSessionId: this.#deps.session.sessionId(),
          text: request.text,
          ...(attachments.value.length > 0 ? { attachments: attachments.value } : {}),
        };
        const written = await this.#append("ownerMessage", record);
        if (!written.ok) return written;
        return ok({ messageId, requestId });
      } catch (error) {
        if (isAbortError(error)) return this.#abortedFailure();
        throw error;
      }
    });
  }

  attachHandoff(request: HandoffRequest, signal?: AbortSignal): Promise<Outcome<HandoffSelection>> {
    return traced(this.#deps, "child-runtime", "attachHandoff", async () => {
      if (signal?.aborted) return this.#abortedFailure();
      const assignment = this.#assignment("attach_handoff");
      if (!assignment.ok) return assignment;
      const requestId = assignment.value.activeRequestId!;
      const selected: string[] = [];
      const bindings: ResultBinding[] = [];
      for (const ref of request.refs) {
        if (selected.includes(ref)) continue;
        const binding = this.#bindResult(ref);
        if (!binding.ok) return binding;
        selected.push(ref);
        bindings.push(binding.value);
      }
      const saved = this.#saveSelection(requestId, bindings);
      if (!saved.ok) return saved;
      return ok({ requestId, selected });
    });
  }

  /** Keeps the selection in state.json, so a /reload before the settle does not drop it (#35). */
  #saveSelection(requestId: string, bindings: ResultBinding[]): Outcome<true> {
    const selection = { requestId, bindings };
    const limit = Math.floor(this.#settings.mailbox.stateLimitBytes / SELECTION_STATE_DIVISOR);
    const actual = utf8Bytes(JSON.stringify(selection));
    if (actual > limit)
      return fail(
        "too_large",
        `The selection would take ${actual} bytes of the agent state; the limit is ${limit} bytes.`,
        "Call attach_handoff again with fewer results; the earlier selection is unchanged.",
        { limit, actual },
      );
    try {
      this.#mutate((s) => {
        if (s.activeRequestId !== requestId)
          throw new Error("the assignment changed while the selection was being saved");
        return bindings.length > 0
          ? { ...s, handoffSelection: selection }
          : without(s, "handoffSelection");
      });
    } catch (error) {
      return fail(
        "io",
        `The selection could not be saved: ${errorText(error)}`,
        "Call attach_handoff again; if it repeats, ask the owner to restart the agent.",
      );
    }
    return ok(true);
  }

  async #append<K extends "ask" | "ownerMessage">(
    kind: K,
    record: K extends "ask" ? AskRecord : OwnerMessageRecord,
  ): Promise<Outcome<true>> {
    try {
      await this.#deps.store.append(this.#mailbox, kind, record as never);
      return ok(true);
    } catch (error) {
      if (errorCode(error) === "RECORD_TOO_LARGE")
        return fail(
          "too_large",
          errorText(error),
          "Shorten the text or send fewer or smaller files.",
        );
      return fail(
        "io",
        `The ${kind} record could not be written: ${errorText(error)}`,
        "Retry; if it repeats, ask the owner to restart the agent.",
      );
    }
  }

  // -- view ---------------------------------------------------------------------------------

  #changed(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        this.#deps.logger.warn("child-runtime: a view listener threw", { error: errorText(error) });
      }
    }
  }

  #localActivity(): LocalActivity {
    if (!this.#ready) return "unknown";
    if (this.#askPending || this.#approvals.pending() !== undefined) return "blocked";
    return this.#deps.session.isIdle() ? "idle" : "working";
  }

  /** Honest about what a child cannot know: its ancestors are unknown, shown as `?`. */
  #snapshot(): AgentViewSnapshot {
    const contract = this.#deps.identity.child;
    const ownTools = this.#deps.ownTools?.();
    return {
      agents: [],
      stale: false,
      unavailable: !this.#ready,
      breadcrumb: [
        { text: "?" },
        contract
          ? {
              text: displayIdentity(contract.definition, contract.label),
              role: contract.definition,
              sessionId: this.#deps.session.sessionId(),
            }
          : { text: "?" },
      ],
      ...(ownTools ? { ownTools } : {}),
      identityOnly: true,
      refreshedAt: this.#deps.clock.now(),
    };
  }
}
