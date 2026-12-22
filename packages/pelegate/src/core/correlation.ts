// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: result refs, label rules and chooseLabel from storage.ts/core.ts/agent-controller.ts, plus request-id correlation over mailbox records.
//
// Request/result correlation and label rules. Pure: no I/O, no time.

import { UUID_PATTERN } from "../kinds/patterns.ts";
import {
  formatResultRef,
  isValidLabel,
  parseResultRef,
  type ResultRef,
} from "../kinds/result-ref.ts";
import type {
  AnyRecord,
  ApprovalRequestRecord,
  AskRecord,
  RequestRecord,
  ResultRecord,
} from "../ports/records.ts";

/** Longest agent label. Must agree with LABEL_PATTERN (a test pins that). */
export const LABEL_MAX_LENGTH = 32; // pelegate-protocol: the label pattern allows 1 + 31 characters

const UUID_RE = new RegExp(UUID_PATTERN);

// One implementation of the ref format lives in kinds/result-ref.ts; core re-exports it.
export { formatResultRef, isValidLabel, parseResultRef, type ResultRef };

export function isRequestId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/**
 * Turns a definition name into a label base: lowercase, runs of other characters become `-`,
 * a leading non-letter gets an `a` prefix, trimmed to leave `reserve` characters for a suffix.
 */
export function labelBase(definition: string, reserve = 0): string {
  let base = definition
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_0-9]+/, "");
  if (!base) base = "agent";
  base = base.slice(0, LABEL_MAX_LENGTH - reserve).replace(/-+$/, "");
  return base || "agent";
}

/** Herdsman's chooseLabel: `base`, else `base-2`, `base-3`, ... the first not in `taken`. */
export function chooseLabel(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  // Terminates by pigeonhole: at most taken.size suffixes are occupied.
  // The first suffix is -2, as in herdsman labels.
  for (let n = 1; ;) {
    n++;
    const suffix = `-${n}`;
    const candidate = `${labelBase(base, suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** The label for a new agent of `definition`, unique among `taken`. Always valid. */
export function deriveLabel(definition: string, taken: ReadonlySet<string>): string {
  return chooseLabel(labelBase(definition), taken);
}

/** Records grouped under one request id. */
export interface RequestThread {
  requestId: string;
  request?: RequestRecord;
  /** Every non-request, non-result record that names this request, in input order. */
  others: AnyRecord[];
  asks: AskRecord[];
  /** The approval requests of held tool calls raised under this request. */
  approvals: ApprovalRequestRecord[];
  result?: ResultRecord;
}

/** The request id a record belongs to: a request's own id, else its `requestId`. */
export function requestIdOf(record: AnyRecord): string | undefined {
  if (record.kind === "request") return record.id;
  return "requestId" in record ? record.requestId : undefined;
}

/**
 * Groups records by request id. A later `result` for the same request replaces an earlier one
 * only when it was created later, so replays of an old write never hide the final outcome.
 */
export function correlate(records: readonly AnyRecord[]): Map<string, RequestThread> {
  const threads = new Map<string, RequestThread>();
  for (const record of records) {
    const requestId = requestIdOf(record);
    if (requestId === undefined) continue;
    let thread = threads.get(requestId);
    if (!thread)
      threads.set(requestId, (thread = { requestId, others: [], asks: [], approvals: [] }));
    if (record.kind === "request") thread.request = record;
    else if (record.kind === "result") {
      if (!thread.result || record.createdAt >= thread.result.createdAt) thread.result = record;
    } else {
      thread.others.push(record);
      if (record.kind === "ask") thread.asks.push(record);
      if (record.kind === "approvalRequest") thread.approvals.push(record);
    }
  }
  return threads;
}

/** True when the request has a settled result. */
export function hasResult(thread: RequestThread | undefined): boolean {
  return thread?.result !== undefined;
}

/** The approval request an answer's `approvalId` names, from this thread's approvals. */
export function findApproval(
  thread: RequestThread | undefined,
  approvalId: string,
): ApprovalRequestRecord | undefined {
  return thread?.approvals.find((approval) => approval.id === approvalId);
}

/** The ask a reply `askId` answers, from this thread's asks. */
export function findAsk(thread: RequestThread | undefined, askId: string): AskRecord | undefined {
  return thread?.asks.find((ask) => ask.id === askId);
}
