// Service interfaces: what tools, commands and the UI call. Frozen by the lead before Phase 3
// (design section 2.2). Services return plain result objects; tools and commands format them.
//
// Decisions:
// - Expected failures (unknown agent, depth exceeded, hc not running) are returned as
//   `{ ok: false, error }` with a cause and an action, never thrown, so every tool formats them the
//   same way. Thrown errors mean a bug or an unexpected I/O failure; the pi adapter reports those.
// - Services are built per process with a SelfIdentity, so methods do not take the caller's scope.
// - `stop` lives on DelegationService (it ends what delegate started). The design's work breakdown
//   lists "stop with descendants" under T2.4; the lead assigns the implementation.
// - Agents are addressed by label, unique per owner.

import type { OnBehalfOf } from "./approval.ts";
import type { ApprovalExpansion, DefinitionSummary, Harness } from "./definitions.ts";
import type { HcInterruptResult, HcMachine, HcStatusState, TerminalId } from "./hc.ts";
import type {
  AgentLifecycle,
  ApprovalDecision,
  ApprovalScope,
  Attachment,
  BackgroundTaskSummary,
  ModelSource,
  PendingApproval,
  UsageTotals,
} from "./records.ts";
import type { EvidencePage, EvidencePageRequest, TranscriptEntry } from "./store.ts";
import type { Unsubscribe } from "./runtime.ts";

export type { ModelSource };

export type ServiceErrorCode =
  /** Parameters failed a check the schema cannot express. */
  | "invalid_request"
  /** No such agent, definition, session, evidence or peer. */
  | "not_found"
  | "depth_exceeded"
  /** `delegation.maxConcurrentChildren` reached. */
  | "capacity"
  /** The label is taken by a live agent. */
  | "label_taken"
  /** The agent is not in a state that accepts this (no active request, already settled). */
  | "not_live"
  /** reply_agent without a pending await_owner question. */
  | "no_pending_ask"
  /** answer_tool_call for a held call that is not pending (unknown, answered, expired, withdrawn). */
  | "no_pending_approval"
  /** await_owner while another question is pending. */
  | "ask_pending"
  /** delegation.contextRetirement refuses to resume this session, or a retired child to start one. */
  | "retired"
  /** A model or cwd override that is not allowed, or an approval the caller's own owner did not give. */
  | "not_allowed"
  /** A record or attachment exceeds its size limit. */
  | "too_large"
  /** hc is unreachable or incompatible. */
  | "hc_unavailable"
  /** Peers need this session to run inside hc. */
  | "peers_unavailable"
  | "launch_failed"
  | "startup_timeout"
  /** The caller's AbortSignal fired; any partial launch was rolled back. */
  | "aborted"
  /** The calling agent is being stopped by its owner (its state carries `stoppingAt`). */
  | "owner_stopping"
  | "io";

export interface ServiceError {
  code: ServiceErrorCode;
  /** What went wrong, with the values involved. */
  message: string;
  /** What the caller (model or user) should do next. */
  action: string;
  /** Machine-readable extras for renderers, such as `{ limit, actual }`. */
  detail?: Readonly<Record<string, unknown>>;
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: ServiceError };

/** Background work that runs between `session_start` and `session_shutdown`. */
export interface Lifecycle {
  /** Start watchers and subscriptions. Idempotent. */
  start(signal?: AbortSignal): Promise<void>;
  /** Stop everything started. Idempotent; never throws. */
  stop(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Delegation

/** `delegate_agent` input, after schema validation. */
export interface DelegateRequest {
  definition: string;
  task: string;
  /** Matches `^[a-z][a-z0-9_-]{0,31}$`; derived from the definition when absent. */
  label?: string;
  /** Local file paths or exact `result:<label>#<n>` refs. */
  files?: string[];
  model?: string;
  thinking?: string;
  cwd?: string;
  /** For a `harness: any` definition; a definition of one harness refuses the other. */
  harness?: Harness;
}

/** `resume_agent` input. */
export interface ResumeRequest {
  /** `result:<label>#<n>`, an exact session file path, or a session UUID. */
  session: string;
  task: string;
  files?: string[];
}

export interface DelegateResult {
  label: string;
  runId: string;
  requestId: string;
  terminalId: TerminalId;
  definition: string;
  /** The file that defines it, when the last one that did is the project's own. */
  projectDefinition?: string;
  /** The program that runs the child. */
  harness: Harness;
  cwd: string;
  sessionId: string;
  /** For the user: `hc attach <terminal>`. */
  attachCommand: string;
  /** The model the agent was launched with when known (absent for a host default the argv does not name). */
  model?: string;
  /** Where the model came from. Thinking levels are not covered. */
  modelSource: ModelSource;
  /** What `approvalTools: ["*"]` became; absent when the definition does not use it (#377). */
  approvalExpansion?: ApprovalExpansion;
  /** Non-fatal notes, such as a skipped attachment. */
  warnings: string[];
}

/**
 * One agent that last reported background tasks, and how its stop went: `exited` when its process
 * ended without `terminal.kill` (before the stop, on interrupt or on SIGTERM; pi-bg's TERM grace
 * probably ran, but a crash or an outside kill gives no proof of it), `killed` when it had to be killed (the tasks may have lost their grace), `unconfirmed`
 * when it was not confirmed stopped (the tasks may still run).
 */
export interface StoppedTasks {
  label: string;
  count: number;
  ids: string[];
  outcome: "exited" | "killed" | "unconfirmed";
}

export interface StopResult {
  label: string;
  /** Labels stopped, the target first, then descendants. */
  stopped: string[];
  /** Terminals removed from hc. */
  removed: TerminalId[];
  /** Agents that held running background tasks, and how their shutdown went. Empty when none did. */
  tasks: StoppedTasks[];
  /** Kept so resume_agent can continue it. */
  sessionFile?: string;
  /** The stopped agent ran on Claude Code, which cannot be resumed. */
  claude?: boolean;
  warnings: string[];
}

export interface DelegationService {
  /**
   * Validate depth, capacity and definition; claim the mailbox; write bootstrap and request;
   * launch; wait for the child's startup outcome within `launch.startupTimeoutMs`. If `signal`
   * aborts or the wait fails, kill and remove the terminal and release the claim.
   */
  delegate(request: DelegateRequest, signal?: AbortSignal): Promise<Outcome<DelegateResult>>;
  /** Like delegate, continuing an existing pi session file in its original cwd. */
  resume(request: ResumeRequest, signal?: AbortSignal): Promise<Outcome<DelegateResult>>;
  /** interrupt, wait `delegation.stopGraceMs`, kill, rm after `finished`; descendants too. */
  stop(label: string, signal?: AbortSignal): Promise<Outcome<StopResult>>;
}

// ---------------------------------------------------------------------------------------------
// Messaging (owner side)

/** `steer_agent`, `interrupt_agent` and `reply_agent` input. */
export interface AgentMessageRequest {
  agent: string;
  message: string;
  files?: string[];
}

export interface MessageReceipt {
  label: string;
  /** The written record's id. */
  recordId: string;
  /** The assignment it applies to. */
  requestId: string;
  /** Attachments as stored. */
  attachments: Attachment[];
}

export interface InterruptReceipt extends MessageReceipt {
  /** What `terminal.interrupt` observed; absent when the agent has no live terminal. */
  hc?: HcInterruptResult;
}

/**
 * Owner-to-child messages, plus the owner-side watcher that delivers child-to-owner records
 * (ask, ownerMessage, result) through Notifier (amendment A7). `start` begins watching every
 * mailbox of this owner.
 */
export interface MessagingService extends Lifecycle {
  steer(request: AgentMessageRequest, signal?: AbortSignal): Promise<Outcome<MessageReceipt>>;
  /** Writes the interrupt record and calls `terminal.interrupt` (design section 4.5). */
  interrupt(request: AgentMessageRequest, signal?: AbortSignal): Promise<Outcome<InterruptReceipt>>;
  /** Answers the agent's pending ask; `no_pending_ask` otherwise. */
  reply(request: AgentMessageRequest, signal?: AbortSignal): Promise<Outcome<MessageReceipt>>;
  /**
   * Decides a tool call the agent holds for approval (or revokes a run-scoped grant);
   * `no_pending_approval` with the cause when the call is not pending (#235). An approval for a tool
   * the caller cannot run without asking waits for the caller's own owner first; `not_allowed` when
   * that owner did not approve it (#403).
   */
  answerToolCall(
    request: AnswerToolCallRequest,
    signal?: AbortSignal,
  ): Promise<Outcome<ApprovalReceipt>>;
}

/** `answer_tool_call` input, after schema validation. */
export interface AnswerToolCallRequest {
  agent: string;
  decision: ApprovalDecision;
  /** The request id from the approval notice: `approve` and `deny`. */
  approvalId?: string;
  /** The tool whose run-scoped grant to withdraw: `revoke`. */
  tool?: string;
  /** Text the child sees with a denial. */
  reason?: string;
  /** `approve` only; default `once`. */
  scope?: ApprovalScope;
}

export interface ApprovalReceipt {
  label: string;
  recordId: string;
  requestId: string;
  decision: ApprovalDecision;
  /** The tool the decision concerns. */
  tool: string;
  approvalId?: string;
  scope?: ApprovalScope;
  /** The caller's own owner approved it first (#403). */
  passedUp?: true;
  /** `run` was asked for, but the caller's owner approved this call only, so `scope` is `once`. */
  narrowed?: true;
  /** The answering agent's id, as the child will see it. */
  decidedBy: string;
}

// ---------------------------------------------------------------------------------------------
// Status

/** Process liveness, from hc. `removed` means hc returned not_found. */
export type Liveness = "live" | "finished" | "removed" | "unknown";

/** Attention from hc's OSC 7501 status, or `unknown` before the first report. */
export type Activity = HcStatusState | "unknown";

/** One agent's merged state: mailbox lifecycle plus hc liveness and activity. */
export interface AgentStatus {
  label: string;
  runId: string;
  definition: string;
  terminalId?: TerminalId;
  lifecycle: AgentLifecycle;
  liveness: Liveness;
  activity: Activity;
  /** For `blocked`: permission, question or auth. */
  blockedKind?: string;
  turn?: number;
  activeRequestId?: string;
  pendingAskId?: string;
  /** A tool call the agent holds for the owner's decision; absent means none. */
  pendingApproval?: PendingApproval;
  /** Summary of the active task, for the widget. */
  task?: string;
  startedAt?: number;
  lastActivityAt?: number;
  parentLabel?: string;
  depth: number;
  /**
   * Set once the agent is finished: its lifecycle is settled or exited, it has no active request,
   * pending ask or unacknowledged owner record, and the owner has acknowledged its result. The
   * time of the mailbox state's last update. Rows with it are hidden after `ui.finishedRowLingerMs`
   * unless `ui.showFinishedAgents` is on.
   */
  finishedAt?: number;
  /** The agent's own usage, as it last published it. Absent when it published none. */
  usage?: UsageTotals;
  /**
   * Its own usage plus that of every descendant, settled and hidden ones included. Absent when
   * none of them published usage.
   */
  treeUsage?: UsageTotals;
  /** Background tasks the agent last reported running in its process; absent means none. */
  backgroundTasks?: BackgroundTaskSummary;
  /** The agent's active context fill, as pi last reported it; absent when unknown. */
  contextPercent?: number;
}

/**
 * Herdsman's presentation state (presentation.ts `AgentLifecycleState`), derived from AgentStatus
 * by core so the widget code ports unchanged.
 */
export type PresentationState =
  | "working"
  | "blocked"
  | "settling"
  | "done"
  | "starting"
  | "unknown"
  | "lost";

/** Herdsman's `InterruptRecovery`, kept in wire spelling because the widget code reads it so. */
export interface InterruptRecovery {
  request_id: string;
  phase: "awaiting_ack" | "awaiting_settlement" | "awaiting_continuation";
  pending_ms: number;
  overdue: boolean;
  diagnostic?: string;
}

/** One widget row: herdsman's `StatusAgent` with paneId renamed to terminalId. */
export interface AgentViewRow {
  label: string;
  state: PresentationState;
  activeRequestId?: string;
  startupTransition?: { runId: string; activeRequestId?: string };
  definition: string;
  terminalId?: TerminalId;
  sessionId?: string;
  task?: string;
  startedAt?: number;
  model?: string;
  thinking?: string;
  contextPercent?: number;
  /** The row's tree usage (`AgentStatus.treeUsage`). */
  usage?: UsageTotals;
  /** The agent's own running background tasks (`AgentStatus.backgroundTasks`). */
  backgroundTasks?: BackgroundTaskSummary;
  stale?: boolean;
  inactiveMs?: number;
  interruptRecovery?: InterruptRecovery;
  parentLabel?: string;
  /** The held tool call (`AgentStatus.pendingApproval`); the row's state is `blocked`. */
  pendingApproval?: PendingApproval;
}

export interface BreadcrumbSegment {
  text: string;
  sessionId?: string;
  role?: string;
}

/** Herdsman's `StatusSnapshot` without the project-only `execution` field. */
export interface AgentViewSnapshot {
  agents: AgentViewRow[];
  /** The data is older than the last refresh attempt. */
  stale: boolean;
  /** hc or the store could not be read; rows may be missing. */
  unavailable: boolean;
  runStartedAt?: number;
  /** Child widget: ancestry from the root owner to this agent. */
  breadcrumb?: BreadcrumbSegment[];
  /** Child widget: the tools this agent can call. */
  ownTools?: string[];
  /** Child widget: show only the identity line. */
  identityOnly?: boolean;
  refreshedAt?: number;
  /** Finished agents left out of `agents` (see `AgentStatus.finishedAt`). */
  hiddenFinished?: number;
  /**
   * Usage of every agent below this session, hidden rows included; this session's own usage is
   * not in it (pi's footer shows that). Absent when no agent published usage.
   */
  usage?: UsageTotals;
}

/** This session's own activity, shown in the widget header. */
export type LocalActivity = "working" | "blocked" | "idle" | "unknown";

/**
 * The read model the status widgets consume (amendment U1). ui/ and commands/ read only this.
 * Change notifications are not throttled here; the widget coalesces redraws within
 * `ui.redrawCoalesceMs` and animates its spinner on its own `ui.spinnerFrameMs` tick.
 */
export interface AgentView {
  snapshot(): AgentViewSnapshot;
  localActivity(): LocalActivity;
  onChange(listener: () => void): Unsubscribe;
}

/** The owner's attention state as `defer_agent` needs it: deferring reminders for one run. */
export interface AttentionDeferral {
  /**
   * Defer this owner's attention reminders for `label` by `minutes`: no repeat of an outstanding
   * reminder fires until then. Only the owner's local reminder state moves; the child and its
   * mailbox are untouched, so a /reload forgets the defer (like every reminder, see #41).
   */
  deferAttention(label: string, minutes: number): Outcome<DeferAttentionResult>;
}

/** What `defer_agent` reports after a defer was recorded. */
export interface DeferAttentionResult {
  label: string;
  /** The minutes requested, echoed back. */
  minutes: number;
  /** Reminders whose next reminder this defer moved later; 0 means nothing was outstanding. */
  deferred: number;
  /** Earliest ms at which a deferred reminder for this run may next fire. */
  nextReminderAt: number;
}

/**
 * Merges hc events with mailbox states into AgentStatus and serves the AgentView. Its hc
 * subscription and mailbox watch run between `start` and `stop`.
 */
export interface StatusTracker extends Lifecycle, AgentView, AttentionDeferral {
  status(label: string): AgentStatus | undefined;
  all(): AgentStatus[];
  /** Re-read hc and the store now, then notify listeners. */
  refresh(signal?: AbortSignal): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Recovery

export interface RecoveryReport {
  /** Labels whose live terminal was found by `pelegate.*` labels. */
  reattached: string[];
  /** Labels whose terminal is finished or gone; marked exited. */
  exited: string[];
  /** Terminals carrying this owner's labels but no mailbox state; left running and reported. */
  unknownTerminals: TerminalId[];
  /** Cause-and-action messages for mailboxes that could not be read. */
  issues: string[];
}

export interface GcReport {
  removedMailboxes: number;
  removedEvidence: number;
  /** Orphaned children stopped after `delegation.orphanTtlMs`. */
  reclaimedOrphans: string[];
  issues: string[];
}

/** Owner start-up reconciliation (design section 4.6) and retention. */
export interface Recovery {
  recover(signal?: AbortSignal): Promise<RecoveryReport>;
  collectGarbage(signal?: AbortSignal): Promise<GcReport>;
}

// ---------------------------------------------------------------------------------------------
// Inspection

export interface AgentListing {
  agents: AgentStatus[];
  definitions: DefinitionSummary[];
  /** Present when model overrides are enabled. */
  models?: string[];
  warnings: string[];
  /** A child that may start no agent, so no text tells it to. */
  startsNone?: boolean;
  /** Finished agents left out of `agents` because `includeFinished` was not set. */
  hiddenFinished?: number;
}

/** `list_agents` options. */
export interface ListAgentsOptions {
  /** List finished agents too (see `AgentStatus.finishedAt`). */
  includeFinished?: boolean;
}

export interface InspectResult {
  label: string;
  terminalId: TerminalId;
  /** The program that runs the child. */
  harness: Harness;
  liveness: Liveness;
  activity: Activity;
  /** Screen plus `inspect.lines` of history, capped at `inspect.maxBytes`. */
  screen: string;
  /** False when hc returned partial text. */
  complete: boolean;
  truncated: boolean;
  foreground?: { pid: number; name: string; argv: string[] };
  /** The tool call the agent holds for approval, with its arguments in full. */
  approval?: {
    id: string;
    tool: string;
    expiresAt: number;
    args: Record<string, unknown>;
    /** The call is a descendant's (#403). */
    onBehalfOf?: OnBehalfOf;
  };
  /** Tools approved for the rest of the current assignment (revocable). */
  approvalGrants?: string[];
  /** The agent's own usage (`AgentStatus.usage`). */
  usage?: UsageTotals;
  /** Its usage plus its descendants' (`AgentStatus.treeUsage`). */
  treeUsage?: UsageTotals;
}

export interface TranscriptResult {
  label: string;
  sessionFile: string;
  entries: TranscriptEntry[];
  truncated: boolean;
}

/** `read_evidence` input. */
export interface EvidenceReadRequest extends EvidencePageRequest {
  /** `result:<label>#<n>` or an evidence id from an attachment. */
  ref: string;
}

export interface InspectionService {
  listAgents(signal?: AbortSignal, options?: ListAgentsOptions): Promise<Outcome<AgentListing>>;
  inspect(label: string, signal?: AbortSignal): Promise<Outcome<InspectResult>>;
  transcript(label: string, signal?: AbortSignal): Promise<Outcome<TranscriptResult>>;
  readEvidence(request: EvidenceReadRequest, signal?: AbortSignal): Promise<Outcome<EvidencePage>>;
}

// ---------------------------------------------------------------------------------------------
// Child runtime

/** `await_owner` and `notify_owner` input. */
export interface OwnerMessageRequest {
  text: string;
  files?: string[];
}

export interface AskReceipt {
  askId: string;
  requestId: string;
}

export interface NotifyReceipt {
  messageId: string;
  requestId: string;
}

/** `attach_handoff` input: exact `result:<label>#<n>` refs; an empty list clears the selection. */
export interface HandoffRequest {
  refs: string[];
}

export interface HandoffSelection {
  requestId: string;
  selected: string[];
}

export type ChildStartup =
  | { status: "ready"; requestId: string }
  | { status: "failed"; message: string; action: string };

/**
 * The child side (design section 3 steps 4 to 7): verify identity, claim the assignment, inject
 * owner-to-child records in sequence order with dedupe, and write the result on settle.
 */
export interface ChildRuntimeService {
  /** Runs the startup sequence once and writes the startup outcome. Idempotent. */
  start(signal?: AbortSignal): Promise<ChildStartup>;
  stop(): Promise<void>;
  awaitOwner(request: OwnerMessageRequest, signal?: AbortSignal): Promise<Outcome<AskReceipt>>;
  notifyOwner(request: OwnerMessageRequest, signal?: AbortSignal): Promise<Outcome<NotifyReceipt>>;
  attachHandoff(request: HandoffRequest, signal?: AbortSignal): Promise<Outcome<HandoffSelection>>;
  /** This child's widget data. */
  view: AgentView;
}

// ---------------------------------------------------------------------------------------------
// Peers

export interface PeerInfo {
  sessionId: string;
  name: string;
  cwd: string;
  terminalId: TerminalId;
  /** hc's name for the other core the peer runs under; absent for a peer of this core. `message` refuses such a peer. */
  machine?: string;
}

export interface PeerListing {
  /** Excludes this session. */
  peers: PeerInfo[];
  /** Machines hc knows but is not connected to, whose peers are therefore missing from `peers`. */
  disconnected: HcMachine[];
}

export interface PeerMessageRequest {
  /** Session id or unique name. */
  peer: string;
  message: string;
}

export interface PeerMessageReceipt {
  peer: PeerInfo;
  recordId: string;
}

/**
 * Peers (design section 6). `start` labels this session's terminal and watches its inbox;
 * `stop` removes the labels. Peers of other hc cores are listed but cannot be messaged. Outside hc every method returns `peers_unavailable`.
 */
export interface PeerService extends Lifecycle {
  list(signal?: AbortSignal): Promise<Outcome<PeerListing>>;
  message(request: PeerMessageRequest, signal?: AbortSignal): Promise<Outcome<PeerMessageReceipt>>;
}
