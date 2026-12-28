// Mailbox record shapes, ported from pi-herdsman extension/mailbox.ts (Apache-2.0, Copyright
// Jeffrey Boadi) with the design's renames: workspaceId -> scopeId, paneId -> terminalId,
// agentLabel -> label, and herdsman's single RequestRecord split into one kind per `kind` value.
// Every kind's typebox schema in src/kinds/ must produce exactly these types; each kind file
// asserts the equality at compile time.
//
// Decisions:
// - Record `version` restarts at 1: pelegate does not read herdsman's v5 files.
// - `id` is every record's identity for at-least-once dedupe. A `request` record's `id` is also the
//   request id the other kinds correlate to through `requestId`.
// - `terminalId` is optional: the request is written before `terminal.run` returns an address,
//   and identity is proven by `runId` plus the `pelegate.run` label (design section 3 step 4).
// - Herdsman's project evidence fields (required/inherited/local evidence, project assignment ids)
//   are dropped with projects; attachments are one `Attachment` list.

import type { OnBehalfOf } from "./approval.ts";
import type { ContextUsage } from "./runtime.ts";

export type RecordVersion = 1;

/** Fields every mailbox record carries. */
export interface RecordEnvelope {
  version: RecordVersion;
  /** UUID; dedupe key. */
  id: string;
  runId: string;
  ownerSessionId: string;
  scopeId: string;
  label: string;
  terminalId?: string;
  /** `Clock.now()` at write time. */
  createdAt: number;
}

/** A reference to a prior result, `result:<label>#<n>`, and its canonical scoped form. */
export interface ResultBinding {
  ref: string;
  canonicalRef: string;
}

/** A file or result handed from one agent to another. */
export type Attachment =
  /** A file snapshot kept in the evidence store. */
  | { type: "file"; evidenceId: string; name: string; sha256: string; bytes: number }
  /** A small file carried inline, up to `mailbox.inlineAttachmentLimitBytes`. */
  | { type: "inline"; name: string; sha256: string; content: string }
  | { type: "result"; binding: ResultBinding };

/** Owner to child: a new assignment. Its `id` is the request id. */
export interface RequestRecord extends RecordEnvelope {
  kind: "request";
  text: string;
  attachments?: Attachment[];
}

/** Owner to child: cooperative change of direction for the active request. */
export interface SteerRecord extends RecordEnvelope {
  kind: "steer";
  requestId: string;
  text: string;
  attachments?: Attachment[];
}

/**
 * Owner to child: cancel the current operation and continue the same assignment with `text`.
 * hc's `terminal.interrupt` is the primary mechanism; this record is the child's bookkeeping.
 */
export interface InterruptRecord extends RecordEnvelope {
  kind: "interrupt";
  requestId: string;
  text: string;
  attachments?: Attachment[];
}

/** Owner to child: the answer to a pending `ask`. */
export interface ReplyRecord extends RecordEnvelope {
  kind: "reply";
  requestId: string;
  askId: string;
  text: string;
  attachments?: Attachment[];
}

/** Child to owner: an `await_owner` question. At most one is pending per agent. */
export interface AskRecord extends RecordEnvelope {
  kind: "ask";
  requestId: string;
  piSessionId: string;
  question: string;
  attachments?: Attachment[];
}

/** Child to owner: a `notify_owner` message; no reply expected. */
export interface OwnerMessageRecord extends RecordEnvelope {
  kind: "ownerMessage";
  requestId: string;
  piSessionId: string;
  text: string;
  attachments?: Attachment[];
}

/**
 * Child to owner: a held tool call waits for the owner's decision (#235). The record's `id` is the
 * approval id. `args` is the call's input as pi gave it, never truncated: it is capped before
 * the record is written (`approval.argsMaxBytes`), so the owner approves exactly what runs.
 */
export interface ApprovalRequestRecord extends RecordEnvelope {
  kind: "approvalRequest";
  requestId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** The call is a descendant's, passed up because the child may not approve it alone (#403). */
  onBehalfOf?: OnBehalfOf;
  /** When the child gives up waiting and denies the call (`Clock.now()` scale). */
  expiresAt: number;
}

/** What an owner decides about a held call, or about a run-scoped grant. */
export type ApprovalDecision = "approve" | "deny" | "revoke";

/** How long an approval holds: this call only, or the rest of the assignment. */
export type ApprovalScope = "once" | "run";

/**
 * Owner to child: the decision on a held call (`approve`, `deny`: `approvalId` names the
 * request), or the withdrawal of a run-scoped grant (`revoke`: `toolName` names the tool).
 * `decidedBy` is the answering agent's id: an owner agent's decision, never the user's approval.
 */
export interface ApprovalAnswerRecord extends RecordEnvelope {
  kind: "approvalAnswer";
  requestId: string;
  decision: ApprovalDecision;
  approvalId?: string;
  toolName?: string;
  reason?: string;
  scope?: ApprovalScope;
  decidedBy: string;
}

export type ResultErrorCode =
  | "empty_result"
  | "execution_error"
  | "result_too_large"
  | "write_failure"
  | "aborted";

/**
 * How a request ended. `exited` is written by the owner, not the child, when hc reports the
 * terminal finished with no result for the active request, so the owner is always told.
 */
export type ResultOutcome = "completed" | "failed" | "interrupted" | "exited";

/** Child to owner: the settled outcome of one request. */
export interface ResultRecord extends RecordEnvelope {
  kind: "result";
  requestId: string;
  piSessionId: string;
  outcome: ResultOutcome;
  text?: string;
  error?: { code: ResultErrorCode; message: string };
  /** Handoff selected with `attach_handoff`. */
  attachments?: Attachment[];
  contextUsage?: ContextUsage;
  /**
   * Background tasks still running in the child's process when it handed back (the child was
   * nudged once and left them running). Absent means none; commands are bounded.
   */
  runningTasks?: RunningTaskNote[];
  /** Tasks beyond the bounded `runningTasks` list. */
  runningTasksOmitted?: number;
  /**
   * Labels of the child's own agents still working when this request ended as interrupted; the
   * interrupt did not stop them. Absent means none, or that the host cannot say.
   */
  runningAgents?: string[];
  /** Agents beyond the bounded `runningAgents` list. */
  runningAgentsOmitted?: number;
  completedAt: number;
}

/** The running-task summary a child publishes in its state: how many, and the first few ids. */
export interface BackgroundTaskSummary {
  count: number;
  ids: string[];
}

/** One background task named in a result: enough for the owner to recognise it. */
export interface RunningTaskNote {
  id: string;
  command: string;
  description?: string;
}

/**
 * Peer to peer (design section 6). The kind file is T6.1's (`kinds/peer-message.ts`); the shape is
 * frozen here because PeerService and the store are typed against it. Peers have no run, so the
 * envelope's `runId` and `label` hold the sender's session id and display name.
 */
export interface PeerMessageRecord extends RecordEnvelope {
  kind: "peerMessage";
  fromSessionId: string;
  fromName: string;
  fromCwd: string;
  toSessionId: string;
  text: string;
}

/** Every record kind by name. A new kind adds one entry here and one file in src/kinds/. */
export interface RecordKindMap {
  request: RequestRecord;
  steer: SteerRecord;
  interrupt: InterruptRecord;
  reply: ReplyRecord;
  ask: AskRecord;
  ownerMessage: OwnerMessageRecord;
  approvalRequest: ApprovalRequestRecord;
  approvalAnswer: ApprovalAnswerRecord;
  result: ResultRecord;
  peerMessage: PeerMessageRecord;
}

export type KindName = keyof RecordKindMap;
export type AnyRecord = RecordKindMap[KindName];

/** A record as stored: its mailbox sequence number fixes the delivery order within a direction. */
export interface StoredRecord<K extends KindName = KindName> {
  /** Monotonic per mailbox direction (see `KindStorage.directory`), starting at 1. */
  seq: number;
  record: RecordKindMap[K];
}

/**
 * Where an agent stands from the mailbox's point of view (design section 3, status sources).
 * Merged with hc liveness by core/agent-state.ts into the presentation state.
 */
export type AgentLifecycle =
  | "starting"
  | "accepted"
  | "running"
  | "awaiting-owner"
  | "settled"
  | "exited";

/** Why a child refused or could not process an owner-to-child record. */
export type AckCode = "busy" | "idle" | "invalid" | "identity" | "delivery" | "incompatible";

/**
 * Cumulative token and cost usage of one pi session, summed the way pi's own footer sums it:
 * every assistant message, tool result, usage, compaction and branch-summary entry of the session
 * file. `cost` is in the currency pi prices models in (pi prints it as `$`).
 */
export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

/**
 * Where a launched agent's model came from: the call (`override`, kept across resume), the
 * definition, the owner's own model inherited at launch, or the host's default when none was named.
 */
export type ModelSource = "override" | "owner" | "definition" | "host default";

/**
 * Agent state (`state.json`), ported from herdsman's ManagedAgentState.
 *
 * Decision, single writer per phase: the owner writes the initial state (`starting`) before
 * launch; once the child holds the startup claim, only the child writes it. The child fills
 * `terminalId` from its trusted HC_TERMINAL_ID, so the owner never needs to write after launch;
 * recovery finds terminals by label anyway. Owner-side dedupe lives in the store's
 * `markProcessed`, not here.
 */
export interface AgentState {
  version: RecordVersion;
  runId: string;
  ownerSessionId: string;
  scopeId: string;
  label: string;
  terminalId?: string;
  /** hc core id (`hello.core.id`) at launch; a different core later means the terminal id is foreign. */
  coreId?: string;
  piSessionId: string;
  piSessionFile?: string;
  /** Written for a Claude Code child only, so that older builds read pi children; absent means pi. */
  childHarness?: "claude";
  /** Where the launch's model came from, written by the owner at launch; resume reports it. */
  modelSource?: ModelSource;
  /** The tier word of a neutral definition that `model` was resolved from on pi (#472). */
  modelTier?: string;
  definition: string;
  cwd: string;
  depth: number;
  lifecycle: AgentLifecycle;
  activeRequestId?: string;
  pendingAskId?: string;
  completedRequestId?: string;
  lastActivityAt?: number;
  /** Widget fields the child runtime writes on each settle and periodically while working. */
  model?: string;
  thinking?: string;
  contextPercent?: number;
  /** The child's own cumulative usage; absent from children that predate it. */
  usage?: UsageTotals;
  /**
   * Background tasks (pi-bg) the child last saw running in its process; absent means none or no
   * pi-bg. `ids` is bounded (`BACKGROUND_TASK_IDS_MAX`), `count` is the full number.
   */
  backgroundTasks?: BackgroundTaskSummary;
  pendingInterrupt?: {
    recordId: string;
    requestId: string;
    acceptedAt: number;
    settledAt?: number;
    /** Interrupts whose texts are sent along with this one's, oldest first (#160). */
    earlier?: string[];
  };
  /** A message to the owner about a dropped interrupt that is still to be written (#468). */
  interruptNotice?: { requestId: string; text: string };
  /**
   * The outcome of a turn whose request already had a result (#479), still to be sent to the owner
   * as a message. `id` is the message's, so sending it again after a restart writes nothing twice.
   */
  owedOutcome?: { id: string; requestId: string; text: string; attachments?: Attachment[] };
  lastAck?: {
    recordId: string;
    accepted: boolean;
    code?: AckCode;
    message?: string;
    acknowledgedAt: number;
  };
  /**
   * The last request, steer, reply or interrupt the child accepted, in sequence order (#466).
   * `lastAck` moves on to refusals and approval answers, which say nothing about earlier records.
   */
  lastSequencedId?: string;
  /** The `attach_handoff` selection for the active request, kept for a restart (#35). */
  handoffSelection?: { requestId: string; bindings: ResultBinding[] };
  resultError?: {
    code: "write_failure";
    message: string;
    requestId: string;
    attempts: number;
    failedAt: number;
  };
  /**
   * The stop fence: set by the owner (stop_agent or close on result) on every member of the
   * subtree it is stopping, before anything is killed. An agent whose own state carries it starts
   * no agents and gets no notices about its children. A launch writes a fresh state without it.
   */
  stoppingAt?: number;
  /**
   * A tool call the child holds for the owner's decision (#235): set before the wait, cleared
   * after it. At most one: pi preflights the calls of one message in turn.
   */
  pendingApproval?: PendingApproval;
  /** Tools the owner approved for the rest of the current assignment (`scope: run`); cleared by the next request. */
  approvalGrants?: string[];
  /** How the latest held call ended, so a late answer is refused with the true cause. */
  lastApproval?: {
    id: string;
    tool: string;
    outcome: "approved" | "denied" | "expired" | "withdrawn";
    at: number;
    decidedBy?: string;
  };
  updatedAt: number;
}

/** The held call as the state and the status carry it. */
export interface PendingApproval {
  id: string;
  tool: string;
  expiresAt: number;
}

export type StartupStage =
  | "identity"
  | "bootstrap"
  | "definition"
  | "mailbox_state"
  | "request_observer"
  | "settings";

/** Written once by the child; the owner waits for it within `launch.startupTimeoutMs`. */
export type StartupOutcome = {
  version: RecordVersion;
  runId: string;
  ownerSessionId: string;
  scopeId: string;
  label: string;
  at: number;
} & (
  | {
      status: "ready";
      /**
       * What the child actually started with, for the owner to check against its request. Each
       * field is optional: a record without one is valid and that fact is simply not verified.
       */
      echo?: StartupEcho;
    }
  | { status: "failed"; stage: StartupStage; error: string }
);

/** The child's effective model (`provider/id`), real working directory and pi session id. */
export interface StartupEcho {
  model?: string;
  /** Canonical real path of the directory pi runs in. */
  cwd?: string;
  sessionId?: string;
}

/**
 * Written by the owner before launch (design section 4.4). `settings` is the owner's
 * `serializeSettings()` output; the child validates it with `settingsFromSnapshot`.
 */
export interface BootstrapRecord {
  version: RecordVersion;
  /** The owner's pelegate package version; a child with a different version refuses to start. */
  pelegateVersion: string;
  runId: string;
  ownerSessionId: string;
  scopeId: string;
  label: string;
  depth: number;
  definition: string;
  allowedDefinitions: string[];
  /** Fresh launches pass `--session-id`; absent on resume. */
  childSessionId?: string;
  settings: unknown;
}
