// What one agent's mailbox says, read from the store for StatusTracker: the task summary, when the
// run started, the oldest owner-to-child record the child has not acknowledged, and whether a
// result still waits for delivery. Reads only; the child is the writer of everything here.

import type { MailboxFacts, UnacknowledgedFact } from "../core/agent-state.ts";
import type { AgentState } from "../ports/records.ts";
import type { MailboxId, MailboxStore } from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import { summarizeTask } from "./screen-excerpt.ts";
import type { MailboxRecordCache } from "./status-records.ts";

export interface MailboxView {
  mailbox: MailboxId;
  state: AgentState;
  facts: MailboxFacts;
  /** When the active request was written; the start of its wall-clock budget. */
  requestCreatedAt?: number;
}

const VIEW_KINDS = ["request", "steer", "interrupt", "reply", "result"] as const;

/** With `cache`, only records not seen by an earlier call are read; the view is the same. */
export function readMailboxView(
  store: Pick<MailboxStore, "list" | "processedIds" | "recordNames">,
  settings: Pick<Settings, "inspect">,
  mailbox: MailboxId,
  state: AgentState,
  cache?: MailboxRecordCache,
): MailboxView {
  const records =
    cache !== undefined
      ? cache.read(store, mailbox, state.runId, VIEW_KINDS)
      : store.list(mailbox, VIEW_KINDS);
  // Each side's processed file is read once, and only if a record needs it.
  const snapshots = new Map<"owner" | "child", ReadonlySet<string>>();
  const isProcessed = (side: "owner" | "child", id: string): boolean => {
    let snapshot = snapshots.get(side);
    if (snapshot === undefined) {
      snapshot = store.processedIds(mailbox, side);
      snapshots.set(side, snapshot);
    }
    return snapshot.has(id);
  };
  const requests = records.flatMap((s) => (s.record.kind === "request" ? [s.record] : []));
  const answered = new Set(
    records.flatMap((s) => (s.record.kind === "result" ? [s.record.requestId] : [])),
  );
  const active = requests.find((r) => r.id === state.activeRequestId);
  const shown = active ?? requests.at(-1);

  const completionPending = records.some(
    (s) =>
      s.record.kind === "result" &&
      (s.record.requestId === state.activeRequestId ||
        s.record.requestId === state.completedRequestId) &&
      !isProcessed("owner", s.record.id),
  );

  // #432: the child can act on a record and then fail to save its mark. It accepts the listed kinds
  // in sequence order, so the last one it accepted and those sent before it are done too. A refusal
  // shows no such thing (stale records are refused ahead of the deliveries of the same pass), nor
  // does an approval answer, which overtakes held records and is left out of VIEW_KINDS for that
  // reason. Both replace `lastAck`, so the child also keeps `lastSequencedId` (#466). An older
  // child writes only `lastAck`, so the later of the two counts.
  const last = state.lastAck;
  const accepted = [state.lastSequencedId, last?.accepted ? last.recordId : undefined];
  const doneSeq = records.reduce(
    (max, s) => (accepted.includes(s.record.id) ? Math.max(max, s.seq) : max),
    0,
  );

  let unacknowledged: UnacknowledgedFact | undefined;
  for (const { seq, record } of records) {
    if (record.kind === "result") continue;
    const requestId = record.kind === "request" ? record.id : record.requestId;
    if (answered.has(requestId)) continue; // the assignment already ended; the record is moot
    if (state.lastAck?.recordId === record.id) continue; // acknowledged, even if refused
    if (seq <= doneSeq && record.runId === state.runId) continue;
    if (isProcessed("child", record.id)) continue;
    unacknowledged = {
      id: record.id,
      kind: record.kind,
      requestId,
      createdAt: record.createdAt,
    };
    break;
  }

  const facts: MailboxFacts = {
    state,
    completionPending,
    ...(shown !== undefined
      ? { task: summarizeTask(shown.text, settings.inspect.taskSummaryChars) }
      : {}),
    ...(requests[0] !== undefined ? { startedAt: requests[0].createdAt } : {}),
    ...(unacknowledged !== undefined ? { unacknowledged } : {}),
  };
  return {
    mailbox,
    state,
    facts,
    ...(active !== undefined ? { requestCreatedAt: active.createdAt } : {}),
  };
}
