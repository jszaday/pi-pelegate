// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: agentControlState, the projected presentation state, projectInterruptRecovery and normalizeHerdrLifecycleState rebuilt over the mailbox lifecycle plus hc liveness and activity.
//
// Merges the mailbox lifecycle (authoritative for the assignment) with hc liveness and activity
// (authoritative for the process and for attention) into AgentStatus, and derives herdsman's
// presentation state and widget row from it. Pure: `now` is an argument.

import type { AgentLifecycle, AgentState } from "../ports/records.ts";
import type {
  Activity,
  AgentStatus,
  AgentViewRow,
  InterruptRecovery,
  Liveness,
  PresentationState,
} from "../ports/services.ts";
import type { Settings } from "../settings/schema.ts";
import { inactivity } from "./health.ts";

export type AgentStateSettings = Pick<Settings["delegation"], "interruptRecoveryGraceMs"> &
  Pick<Settings["health"], "inactivityMs">;

/** What hc reports about the agent's terminal. */
export interface HcFacts {
  liveness: Liveness;
  activity: Activity;
  /** For `blocked`: permission, question or auth. */
  blockedKind?: string;
  terminalId?: string;
}

/** An owner-to-child record the child has not acknowledged yet. */
export interface UnacknowledgedFact {
  id: string;
  kind: string;
  /** The assignment it applies to (an interrupt's `requestId`). */
  requestId?: string;
  createdAt: number;
}

/** What the mailbox says about the agent, read by the caller from the store. */
export interface MailboxFacts {
  state: AgentState;
  task?: string;
  startedAt?: number;
  parentLabel?: string;
  /** The oldest unacknowledged owner-to-child record, if any. */
  unacknowledged?: UnacknowledgedFact;
  /** A result for the active or completed request exists and has not been collected, or could not be read. */
  completionPending: boolean;
  /** The agent has unfinished child work of its own, so it is blocked on them while idle. */
  waitingForChildren?: boolean;
}

/** Herdsman's normalizeHerdrLifecycleState: only the four known states count. */
export type ControlActivity = "idle" | "working" | "blocked" | "done" | "unknown";

export function normalizeActivity(activity: Activity): ControlActivity {
  if (activity === "idle") return "idle";
  if (activity === "working") return "working";
  if (activity === "blocked") return "blocked";
  if (activity === "done") return "done";
  return "unknown";
}

const RUNNING: readonly AgentLifecycle[] = ["starting", "accepted", "running", "awaiting-owner"];

/** The mailbox lifecycle, except that a gone terminal ends any unsettled assignment as `exited`. */
export function mergeLifecycle(lifecycle: AgentLifecycle, liveness: Liveness): AgentLifecycle {
  return (liveness === "finished" || liveness === "removed") && RUNNING.includes(lifecycle)
    ? "exited"
    : lifecycle;
}

const FINISHED: readonly AgentLifecycle[] = ["settled", "exited"];

/**
 * When the agent finished, or undefined while it is not finished. Finished means the assignment is
 * over and the owner has seen its end: the mailbox lifecycle is settled or exited, nothing is
 * active, asked, unacknowledged or failing to write, and the owner acknowledged (marked processed)
 * the result. The time is the state's last update. Terminal liveness does not matter, and neither
 * do the agent's own children: a settled agent's assignment is over, and closing it reaps any
 * descendant still live (structured concurrency).
 */
export function finishedAt(mailbox: MailboxFacts): number | undefined {
  const { state } = mailbox;
  if (!FINISHED.includes(state.lifecycle)) return undefined;
  if (state.activeRequestId !== undefined || state.pendingAskId !== undefined) return undefined;
  if (mailbox.completionPending || mailbox.unacknowledged !== undefined) return undefined;
  if (state.resultError !== undefined) return undefined;
  return state.updatedAt;
}

export type FinishedRowSettings = Pick<
  Settings["ui"],
  "showFinishedAgents" | "finishedRowLingerMs"
>;

/** A finished agent is left out of the widget and list_agents once its linger time has passed. */
export function hidesFinished(
  status: Pick<AgentStatus, "finishedAt">,
  now: number,
  settings: FinishedRowSettings,
): boolean {
  return (
    !settings.showFinishedAgents &&
    status.finishedAt !== undefined &&
    now - status.finishedAt >= settings.finishedRowLingerMs
  );
}

/**
 * The owner may close this agent's terminal on result: it is finished (above) and hc still holds
 * its terminal. A child waiting on its own children is never finished, because it keeps its active
 * request until they settle (the settle barrier).
 */
export function closableOnSettle(status: Pick<AgentStatus, "finishedAt" | "liveness">): boolean {
  return (
    status.finishedAt !== undefined &&
    (status.liveness === "live" || status.liveness === "finished")
  );
}

export function mergeStatus(mailbox: MailboxFacts, hc: HcFacts): AgentStatus {
  const { state } = mailbox;
  const terminalId = hc.terminalId ?? state.terminalId;
  const finished = finishedAt(mailbox);
  return {
    label: state.label,
    runId: state.runId,
    definition: state.definition,
    ...(terminalId !== undefined ? { terminalId } : {}),
    lifecycle: mergeLifecycle(state.lifecycle, hc.liveness),
    liveness: hc.liveness,
    activity: hc.activity,
    ...(hc.blockedKind !== undefined ? { blockedKind: hc.blockedKind } : {}),
    ...(state.activeRequestId !== undefined ? { activeRequestId: state.activeRequestId } : {}),
    ...(state.pendingAskId !== undefined ? { pendingAskId: state.pendingAskId } : {}),
    ...(state.pendingApproval !== undefined ? { pendingApproval: state.pendingApproval } : {}),
    ...(mailbox.task !== undefined ? { task: mailbox.task } : {}),
    ...(mailbox.startedAt !== undefined ? { startedAt: mailbox.startedAt } : {}),
    ...(state.lastActivityAt !== undefined ? { lastActivityAt: state.lastActivityAt } : {}),
    ...(mailbox.parentLabel !== undefined ? { parentLabel: mailbox.parentLabel } : {}),
    depth: state.depth,
    ...(finished !== undefined ? { finishedAt: finished } : {}),
  };
}

/** Herdsman's agentControlState: the live projection once the agent is known to be present. */
export function controlState(input: {
  activity: ControlActivity;
  activeRequestId?: string;
  completionPending: boolean;
  handoffPending: boolean;
  waitingForOwner: boolean;
  recoveryPending: boolean;
}): "working" | "blocked" | "settling" | "unknown" {
  if (input.completionPending || input.handoffPending || input.recoveryPending) return "settling";
  if (input.activeRequestId) {
    if (input.activity === "working") return "working";
    if (input.waitingForOwner) return input.activity === "unknown" ? "unknown" : "blocked";
    if (input.activity === "blocked") return "blocked";
    return "unknown";
  }
  return input.activity === "idle" || input.activity === "done" ? "settling" : "unknown";
}

/** Herdsman's projected row state, for a status already merged with hc. */
export function presentationState(status: AgentStatus, mailbox: MailboxFacts): PresentationState {
  const resultError = mailbox.state.resultError !== undefined;
  if (mailbox.completionPending || resultError) return "settling";
  // The assignment is over and delivered: done, whether or not the terminal is still open (an
  // idle settled child is not "settling", and a closed one is not "lost"). Exited counts only when
  // a stop marked it (it carries the stop fence); a crash, even with its synthetic result
  // delivered, stays "lost". A live terminal that reports working is not done yet.
  const ended =
    mailbox.state.lifecycle === "settled" ||
    (mailbox.state.lifecycle === "exited" && mailbox.state.stoppingAt !== undefined);
  if (
    ended &&
    status.activeRequestId === undefined &&
    mailbox.unacknowledged === undefined &&
    !(status.liveness === "live" && normalizeActivity(status.activity) === "working")
  )
    return "done";
  if (status.liveness === "finished" || status.liveness === "removed") return "lost";
  if (status.lifecycle === "starting") return "starting";
  if (status.liveness === "unknown") return "unknown";
  // A call held for the owner's decision: the child waits for the owner and is not working, though
  // hc reports its terminal as working while the tool call is held (#235).
  if (status.pendingApproval !== undefined && status.activeRequestId !== undefined)
    return "blocked";
  const activity = normalizeActivity(status.activity);
  const live = controlState({
    activity,
    ...(status.activeRequestId !== undefined ? { activeRequestId: status.activeRequestId } : {}),
    completionPending: false,
    handoffPending: mailbox.unacknowledged !== undefined,
    waitingForOwner: status.pendingAskId !== undefined || status.lifecycle === "awaiting-owner",
    recoveryPending: false,
  });
  const waitingForChildren =
    mailbox.waitingForChildren === true &&
    status.activeRequestId !== undefined &&
    (activity === "idle" || activity === "done") &&
    mailbox.unacknowledged === undefined;
  return waitingForChildren ? "blocked" : live;
}

/**
 * Herdsman's projectInterruptRecovery. Phases: `awaiting_ack` (record written, child silent),
 * `awaiting_settlement` (accepted, turn not settled), `awaiting_continuation` (settled, the
 * continuation has not started). `overdue` once the phase has lasted `interruptRecoveryGraceMs`.
 * `retainedUnverified` adds herdsman's do-not-replay diagnostic.
 */
export function interruptRecovery(
  input: {
    pendingInterrupt?: AgentState["pendingInterrupt"];
    unacknowledgedInterrupt?: UnacknowledgedFact;
    retainedUnverified?: boolean;
  },
  now: number,
  settings: Pick<Settings["delegation"], "interruptRecoveryGraceMs">,
): InterruptRecovery | undefined {
  const marker = input.pendingInterrupt;
  const record = input.unacknowledgedInterrupt;
  if (!marker && record?.kind !== "interrupt") return undefined;
  const phase: InterruptRecovery["phase"] = !marker
    ? "awaiting_ack"
    : marker.settledAt === undefined
      ? "awaiting_settlement"
      : "awaiting_continuation";
  const since = marker ? (marker.settledAt ?? marker.acceptedAt) : record!.createdAt;
  const age = Number.isFinite(since) && since >= 0 ? Math.max(0, now - since) : 0;
  return {
    request_id: marker?.requestId ?? record!.requestId ?? record!.id,
    phase,
    pending_ms: age,
    overdue: age >= settings.interruptRecoveryGraceMs,
    ...(input.retainedUnverified
      ? { diagnostic: "The retained interrupt request could not be verified; do not replay it." }
      : {}),
  };
}

/** Extra row data the tracker knows and the mailbox does not. */
export interface RowExtras {
  sessionId?: string;
  model?: string;
  thinking?: string;
  contextPercent?: number;
  /** The agent's tree usage (its own plus its descendants'). */
  usage?: AgentViewRow["usage"];
  backgroundTasks?: AgentViewRow["backgroundTasks"];
  /** The retained interrupt record could not be verified. */
  retainedUnverified?: boolean;
  startupTransition?: AgentViewRow["startupTransition"];
}

/**
 * The widget row for one agent. Herdsman exposes the active request only for working or blocked
 * rows, and computes recovery and staleness only for a live agent with an active request.
 */
export function toViewRow(
  status: AgentStatus,
  mailbox: MailboxFacts,
  now: number,
  settings: AgentStateSettings,
  extras: RowExtras = {},
): AgentViewRow {
  const state = presentationState(status, mailbox);
  const { state: record } = mailbox;
  const eligible =
    status.liveness === "live" &&
    !mailbox.completionPending &&
    record.resultError === undefined &&
    status.activeRequestId !== undefined;
  const recovery =
    eligible && (record.pendingInterrupt || mailbox.unacknowledged?.kind === "interrupt")
      ? interruptRecovery(
          {
            ...(record.pendingInterrupt ? { pendingInterrupt: record.pendingInterrupt } : {}),
            ...(mailbox.unacknowledged ? { unacknowledgedInterrupt: mailbox.unacknowledged } : {}),
            ...(extras.retainedUnverified ? { retainedUnverified: true } : {}),
          },
          now,
          settings,
        )
      : undefined;
  const stale = inactivity(
    {
      liveness: status.liveness,
      presentation: state,
      ...(status.activeRequestId !== undefined ? { activeRequestId: status.activeRequestId } : {}),
      ...(status.lastActivityAt !== undefined ? { lastActivityAt: status.lastActivityAt } : {}),
      ...(status.pendingAskId !== undefined ? { pendingAskId: status.pendingAskId } : {}),
      ...(status.pendingApproval !== undefined
        ? { pendingApprovalId: status.pendingApproval.id }
        : {}),
      interruptPending: recovery !== undefined || record.pendingInterrupt !== undefined,
      resultPending: mailbox.completionPending,
    },
    now,
    settings,
  );
  const observed = (state === "working" || state === "blocked") && status.activeRequestId;
  return {
    label: status.label,
    state,
    ...(observed ? { activeRequestId: status.activeRequestId! } : {}),
    ...(extras.startupTransition ? { startupTransition: extras.startupTransition } : {}),
    definition: status.definition,
    ...(status.terminalId !== undefined ? { terminalId: status.terminalId } : {}),
    ...(extras.sessionId !== undefined ? { sessionId: extras.sessionId } : {}),
    ...(status.task !== undefined ? { task: status.task } : {}),
    ...(status.startedAt !== undefined ? { startedAt: status.startedAt } : {}),
    ...(extras.model !== undefined ? { model: extras.model } : {}),
    ...(extras.thinking !== undefined ? { thinking: extras.thinking } : {}),
    ...(extras.contextPercent !== undefined ? { contextPercent: extras.contextPercent } : {}),
    ...(extras.usage !== undefined ? { usage: extras.usage } : {}),
    ...(extras.backgroundTasks !== undefined ? { backgroundTasks: extras.backgroundTasks } : {}),
    ...(stale.stale ? { stale: true, inactiveMs: stale.inactiveMs } : {}),
    ...(recovery ? { interruptRecovery: recovery } : {}),
    ...(status.parentLabel !== undefined ? { parentLabel: status.parentLabel } : {}),
    ...(status.pendingApproval !== undefined ? { pendingApproval: status.pendingApproval } : {}),
  };
}
