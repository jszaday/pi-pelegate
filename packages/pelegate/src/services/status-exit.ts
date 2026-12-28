// Settling an agent whose terminal is proven dead (amendment R5, FM-15/16/19). The owner is the
// only writer allowed to touch an agent's state once the child cannot: it appends a synthetic
// `result` with `outcome: "exited"` for the unanswered request and marks the state `exited`, so the
// owner is always told and the slot frees. Shared by StatusTracker (hc `finished`/`removed`),
// Recovery (owner start) and orphan GC; idempotent across restarts and duplicate events.
//
// Two owner processes can reach one dead agent (#26). Every write here is made under the mailbox's
// settle claim and after a fresh read, so one settler checks, appends and writes at a time. One
// that finds the claim held does not wait: it leaves the agent for a later pass. The child takes
// no claim: the store refuses the stand-in if its result got there first (#479).

import type { HcBackend } from "../ports/hc.ts";
import type { Clock, IdGen, Logger } from "../ports/runtime.ts";
import type { AgentState, ResultRecord } from "../ports/records.ts";
import type { MailboxId, MailboxStore, Release, SettleClaimHeld } from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import { isAbortError } from "./shared/abort.ts";
import { fenceScreen, tailBytes } from "./screen-excerpt.ts";

export interface SettleDeps {
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  settings: Pick<Settings, "inspect">;
  hc: Pick<HcBackend, "read">;
  store: Pick<MailboxStore, "readState" | "writeState" | "list" | "append" | "claimSettle">;
}

/** What is known about how the terminal ended. */
export interface DeadFacts {
  terminalId?: string;
  /** hc's finish reason, when it reported one. */
  reason?: string | null;
  exitCode?: number | null;
  signal?: number | null;
  /** hc no longer knows the terminal (removed, or never existed): there is no screen to read. */
  gone: boolean;
  /**
   * The hc core id the death was observed on. Required in practice: with none, nothing is settled,
   * and a state recorded under another core id is refused (R17).
   */
  coreId?: string | undefined;
}

export interface SettleResult {
  /** The state was rewritten as `exited` by this call. */
  marked: boolean;
  /** Id of the synthetic result this call appended. */
  syntheticRecordId?: string;
  /** The request the synthetic result answers. */
  requestId?: string;
  /**
   * An exited state's leftovers (active request, pending ask, approval or interrupt) were cleared
   * by this call: a state write that `marked` does not report.
   */
  cleared?: true;
  /**
   * Why nothing was done: another run owns the mailbox, the agent was already settled, or
   * (`busy`) another process is settling it and a later pass looks again.
   */
  skipped?:
    | "superseded"
    | "already_exited"
    | "already_settled"
    | "missing"
    | "core_unknown"
    | "core_mismatch"
    | "busy";
  /** With `busy`: who holds the settle claim. */
  held?: SettleClaimHeld;
}

const RUNNING_LIFECYCLES = ["starting", "accepted", "running", "awaiting-owner"];

/** The request that has no answer yet, if any. */
export function unansweredRequestId(
  store: Pick<MailboxStore, "list">,
  mailbox: MailboxId,
  state: AgentState,
): string | undefined {
  const candidate =
    state.activeRequestId ??
    // The child never claimed the assignment (crash before startup): the latest request.
    (RUNNING_LIFECYCLES.includes(state.lifecycle)
      ? store.list(mailbox, ["request"]).at(-1)?.record.id
      : undefined);
  if (candidate === undefined) return undefined;
  // A request record that no longer exists (rolled back) has nothing to answer.
  if (!store.list(mailbox, ["request"]).some((r) => r.record.id === candidate)) return undefined;
  const answered = store.list(mailbox, ["result"]).some((r) => r.record.requestId === candidate);
  return answered ? undefined : candidate;
}

export function describeExit(facts: DeadFacts): string {
  if (facts.gone) return "hc no longer lists the terminal (removed or never started)";
  const parts = [`reason ${facts.reason ?? "unknown"}`];
  if (facts.exitCode !== null && facts.exitCode !== undefined)
    parts.push(`exit code ${facts.exitCode}`);
  if (facts.signal !== null && facts.signal !== undefined) parts.push(`signal ${facts.signal}`);
  return `hc reported ${parts.join(", ")}`;
}

async function lastScreen(
  deps: SettleDeps,
  facts: DeadFacts,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (facts.gone || facts.terminalId === undefined) return undefined;
  try {
    const read = await deps.hc.read(
      facts.terminalId,
      { lines: deps.settings.inspect.lines },
      signal,
    );
    const text = tailBytes(read.text.trimEnd(), deps.settings.inspect.maxBytes).text;
    return text === "" ? undefined : text;
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) throw error;
    // The screen is a courtesy; a finished terminal may already have dropped it.
    return undefined;
  }
}

/** Who holds a settle claim and what to do about it, for a log line or a notice. */
export function describeHeldClaim({ claim, pid }: SettleClaimHeld): string {
  const holder = pid === undefined ? "another process" : `process ${pid}`;
  return `${holder} holds its settle claim ${claim}, so it is left for a later pass; if this repeats, end that process, or, if it is not a pelegate process (it took over a dead holder's pid), delete that directory`;
}

/** The settle claim, or the result to return while another process holds it (logged). */
function claimForSettle(deps: SettleDeps, mailbox: MailboxId): Release | SettleResult {
  const taken = deps.store.claimSettle(mailbox);
  if (typeof taken === "function") return taken;
  deps.logger.info(`agent not settled yet: ${describeHeldClaim(taken)}`, {
    mailbox,
    claim: taken.claim,
    pid: taken.pid,
  });
  return { marked: false, skipped: "busy", held: taken };
}

/** Whether an exited state still names work that nothing will do. */
function hasLeftovers(state: AgentState): boolean {
  return (
    state.activeRequestId !== undefined ||
    state.pendingAskId !== undefined ||
    state.pendingApproval !== undefined ||
    state.pendingInterrupt !== undefined
  );
}

/**
 * An exited agent keeps no active request, pending ask or interrupt: delegation's stop marks it
 * exited without clearing them, which would make every scan revisit it. The request becomes the
 * completed one. Re-reads the state; leaves another run's mailbox alone. True when it wrote.
 */
function clearExitedLeftovers(deps: SettleDeps, mailbox: MailboxId, runId: string): boolean {
  const state = deps.store.readState(mailbox);
  if (!state || state.runId !== runId || state.lifecycle !== "exited") return false;
  if (!hasLeftovers(state)) return false;
  const next: AgentState = { ...state, updatedAt: deps.clock.now() };
  if (state.activeRequestId !== undefined) next.completedRequestId = state.activeRequestId;
  delete next.activeRequestId;
  delete next.pendingAskId;
  delete next.pendingApproval;
  delete next.pendingInterrupt;
  deps.store.writeState(mailbox, next);
  return true;
}

/**
 * Marks the run `runId` in `mailbox` exited. A mailbox now owned by another run is left alone
 * (FM-18), as is one already `exited` without an unanswered request.
 */
export async function settleDeadAgent(
  deps: SettleDeps,
  mailbox: MailboxId,
  runId: string,
  facts: DeadFacts,
  signal?: AbortSignal,
): Promise<SettleResult> {
  if (facts.coreId === undefined) return { marked: false, skipped: "core_unknown" };
  const before = deps.store.readState(mailbox);
  if (!before) return { marked: false, skipped: "missing" };
  if (before.coreId !== undefined && before.coreId !== facts.coreId)
    return { marked: false, skipped: "core_mismatch" };
  if (before.runId !== runId) return { marked: false, skipped: "superseded" };
  if (
    before.lifecycle === "exited" &&
    unansweredRequestId(deps.store, mailbox, before) === undefined
  ) {
    if (!hasLeftovers(before)) return { marked: false, skipped: "already_exited" };
    const release = claimForSettle(deps, mailbox);
    if (typeof release !== "function") return release;
    try {
      const cleared = clearExitedLeftovers(deps, mailbox, runId);
      return {
        marked: false,
        skipped: "already_exited",
        ...(cleared ? { cleared } : {}),
      };
    } finally {
      release();
    }
  }
  // A settled agent whose terminal closed (close on result, or a stop after it settled) finished
  // normally: it stays settled, so it reads as done rather than as an exit.
  if (
    before.lifecycle === "settled" &&
    unansweredRequestId(deps.store, mailbox, before) === undefined
  )
    return { marked: false, skipped: "already_settled" };

  // The screen is read before the claim, so a slow hc never holds it.
  const screen = await lastScreen(deps, facts, signal);
  const release = claimForSettle(deps, mailbox);
  if (typeof release !== "function") return release;
  try {
    return await settleClaimed(deps, mailbox, runId, facts, screen);
  } finally {
    release();
  }
}

/** The check, the stand-in result and the state write of `settleDeadAgent`, under the claim. */
async function settleClaimed(
  deps: SettleDeps,
  mailbox: MailboxId,
  runId: string,
  facts: DeadFacts,
  screen: string | undefined,
): Promise<SettleResult> {
  const state = deps.store.readState(mailbox);
  if (!state) return { marked: false, skipped: "missing" };
  if (state.runId !== runId) return { marked: false, skipped: "superseded" };
  const now = deps.clock.now();
  // TODO(#38) P3: a delegation stop (not a launch rollback: the tracker skips a
  // `starting` agent through its rollback, and a resume rollback deletes results of its request)
  // may still remove the mailbox or request right after this check, without taking a claim.
  const requestId = unansweredRequestId(deps.store, mailbox, state);
  let syntheticRecordId: string | undefined;
  if (requestId !== undefined) {
    const lines = [
      `Agent "${state.label}" exited before it reported a result for request ${requestId}; the assignment did not finish.`,
      `${describeExit(facts)}.`,
    ];
    if (state.piSessionFile !== undefined)
      lines.push(
        `Its session file is kept at ${state.piSessionFile}; continue it with resume_agent if the work should go on.`,
      );
    if (screen !== undefined) lines.push("", fenceScreen(screen));
    const record: ResultRecord = {
      version: 1,
      id: deps.ids.uuid(),
      runId,
      ownerSessionId: state.ownerSessionId,
      scopeId: state.scopeId,
      label: state.label,
      ...(facts.terminalId !== undefined ? { terminalId: facts.terminalId } : {}),
      createdAt: now,
      kind: "result",
      requestId,
      piSessionId: state.piSessionId,
      outcome: "exited",
      text: lines.join("\n"),
      error: { code: "execution_error", message: `${describeExit(facts)}.` },
      completedAt: now,
    };
    const stored = await deps.store.append(mailbox, "result", record);
    // Another id: the child's own result got there first (#479), and the stand-in is dropped.
    if (stored.record.id === record.id) syntheticRecordId = record.id;
  }
  if (state.lifecycle === "exited") {
    // A crash between the append and the state write, or a stop that marked it exited and left
    // the request active: the state is exited already, only its leftovers need clearing.
    const cleared = clearExitedLeftovers(deps, mailbox, runId);
    return {
      marked: false,
      ...synthetic(syntheticRecordId, requestId),
      ...(cleared ? { cleared } : {}),
    };
  }
  // Read again: the append may have waited, and a stop or a resume takes no settle claim.
  const latest = deps.store.readState(mailbox);
  if (!latest) return { marked: false, skipped: "missing" };
  if (latest.runId !== runId) return { marked: false, skipped: "superseded" };
  const next: AgentState = { ...latest, lifecycle: "exited", updatedAt: now };
  if (facts.terminalId !== undefined && next.terminalId === undefined)
    next.terminalId = facts.terminalId;
  if (requestId !== undefined) next.completedRequestId = requestId;
  delete next.activeRequestId;
  delete next.pendingAskId;
  delete next.pendingApproval;
  delete next.pendingInterrupt;
  deps.store.writeState(mailbox, next);
  deps.logger.info("agent marked exited", {
    label: state.label,
    runId,
    ...(requestId !== undefined ? { requestId } : {}),
  });
  return { marked: true, ...synthetic(syntheticRecordId, requestId) };
}

/**
 * Whether a settle may have changed what a reader of the mailbox sees: it wrote (a state marked
 * exited, a synthetic result, cleared leftovers), or its fresh read found the mailbox gone, another
 * run's or another core's. Only an agent that was already settled or exited with nothing to clear,
 * or a call with no core, leaves the mailbox alone; whether the caller's view was stale is the
 * caller's to judge.
 */
export function settleChanged(outcome: SettleResult): boolean {
  if (outcome.marked || outcome.syntheticRecordId !== undefined || outcome.cleared) return true;
  return (
    outcome.skipped !== "already_settled" &&
    outcome.skipped !== "already_exited" &&
    outcome.skipped !== "core_unknown"
  );
}

/** The stand-in part of a settle's outcome: nothing when none was stored. */
function synthetic(syntheticRecordId: string | undefined, requestId: string | undefined) {
  return syntheticRecordId !== undefined && requestId !== undefined
    ? { syntheticRecordId, requestId }
    : {};
}
