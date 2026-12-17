// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: taskAcceptanceAllowed/steerAcceptanceAllowed generalised into one rule set driven by each KindDef's delivery policy.
//
// Pure delivery decisions over mailbox records: which to inject now, which to hold, which to drop.
// Nothing here names a kind. Behaviour comes from the KindDef:
// - `delivery.recipient` selects the records this side consumes;
// - `delivery.injection` says how the record enters the session and what state it needs;
// - a record that carries `requestId` refers to an existing assignment; one that does not (a
//   request) opens a new one, with its own id as the request id; a record that carries `askId`
//   answers the pending ask.
// The input order never matters: records are sorted by (directory, seq, id) first.

import type { AnyKindDef, Injection } from "../kinds/contract.ts";
import type { AnyRecord, KindName, StoredRecord } from "../ports/records.ts";
import type { RecipientSide } from "../ports/store.ts";

/** Kind registry lookup, built once from the registry list. */
export type KindIndex = ReadonlyMap<KindName, AnyKindDef>;

export function kindIndex(defs: readonly AnyKindDef[]): KindIndex {
  return new Map(defs.map((def) => [def.name, def]));
}

/** The recipient's state, as far as acceptance rules need it. */
export interface DeliveryState {
  /** The recipient's pi session is not mid-turn. */
  idle: boolean;
  activeRequestId?: string;
  /** The active request already settled; its result is being written or collected. */
  completionPending: boolean;
  pendingAskId?: string;
  /** The tool call the recipient holds for the owner's decision. */
  pendingApprovalId?: string;
}

export type DropReason =
  | "duplicate"
  | "processed"
  | "not-recipient"
  | "unknown-kind"
  /** Refers to an assignment or ask that is not the current one, or one that already settled. */
  | "stale";

export interface Deliverable {
  stored: StoredRecord;
  injection: Injection;
}

export interface DeliveryPlan {
  /** Inject in this order. Each already assumes the earlier ones were injected. */
  deliver: Deliverable[];
  /** Not acceptable yet; the first held record blocks every later one (sequence order). */
  held: StoredRecord[];
  /** Never deliverable: acknowledge as refused or discard, per its kind's `ack`. */
  dropped: { stored: StoredRecord; reason: DropReason }[];
}

const compare = (a: StoredRecord, b: StoredRecord, dirs: (r: StoredRecord) => string): number =>
  dirs(a) < dirs(b)
    ? -1
    : dirs(a) > dirs(b)
      ? 1
      : a.seq - b.seq || (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0);

/** Sorted by (directory, seq, id), so any input order yields the same sequence. */
export function inSequence(records: readonly StoredRecord[], kinds: KindIndex): StoredRecord[] {
  const dir = (r: StoredRecord) => kinds.get(r.record.kind)?.storage.directory ?? "";
  return [...records].sort((a, b) => compare(a, b, dir));
}

const refersTo = (record: AnyRecord): string | undefined =>
  "requestId" in record ? record.requestId : undefined;

type Verdict = "accept" | "hold" | "stale";

function judge(record: AnyRecord, injection: Injection, state: DeliveryState): Verdict {
  if (injection === "notify") return "accept";
  const target = refersTo(record);
  if (target === undefined) {
    // Opens a new assignment: nothing may be active or settling, and the session must be free.
    if (state.activeRequestId !== undefined || state.completionPending) return "hold";
    return state.idle ? "accept" : "hold";
  }
  if (state.activeRequestId !== target || state.completionPending) return "stale";
  if ("askId" in record && record.askId !== state.pendingAskId) return "stale";
  // A decision names the call held now; a revoke names a tool and needs no pending call.
  if ("approvalId" in record && record.approvalId !== state.pendingApprovalId) return "stale";
  if (injection === "prompt") return state.idle ? "accept" : "hold";
  return "accept";
}

/** State after `record` was injected, so later records are judged against it. */
function advance(state: DeliveryState, record: AnyRecord, injection: Injection): DeliveryState {
  if (injection === "notify") return state;
  const next: DeliveryState = { ...state };
  if ("approvalId" in record) delete next.pendingApprovalId;
  if (refersTo(record) === undefined) next.activeRequestId = record.id;
  if ("askId" in record) delete next.pendingAskId;
  // A prompt or interrupt starts a turn; a steer joins the running one.
  if (injection === "prompt" || injection === "interrupt") next.idle = false;
  return next;
}

/**
 * Plans one delivery pass for `side`. `processed` is the recipient's processed-id set
 * (at-least-once delivery: a record may be read again after a crash). A duplicate id within
 * `records` keeps its lowest sequence number. Once a record is held, every later one is held
 * too, so injection order is always sequence order.
 */
export function planDelivery(
  records: readonly StoredRecord[],
  side: RecipientSide,
  kinds: KindIndex,
  state: DeliveryState,
  processed: ReadonlySet<string>,
): DeliveryPlan {
  const plan: DeliveryPlan = { deliver: [], held: [], dropped: [] };
  const seen = new Set<string>();
  let current = state;
  let blocked = false;
  for (const stored of inSequence(records, kinds)) {
    const def = kinds.get(stored.record.kind);
    if (!def) {
      plan.dropped.push({ stored, reason: "unknown-kind" });
      continue;
    }
    if (def.delivery.recipient !== side) {
      plan.dropped.push({ stored, reason: "not-recipient" });
      continue;
    }
    const id = stored.record.id;
    if (processed.has(id)) {
      plan.dropped.push({ stored, reason: "processed" });
      continue;
    }
    if (seen.has(id)) {
      plan.dropped.push({ stored, reason: "duplicate" });
      continue;
    }
    seen.add(id);
    const injection = def.delivery.injection;
    // An `answer` resolves a wait inside the process and is not injected, so no held record blocks
    // it, and it never blocks later ones.
    if (blocked && injection !== "answer") {
      plan.held.push(stored);
      continue;
    }
    const verdict = judge(stored.record, injection, current);
    if (verdict === "stale") plan.dropped.push({ stored, reason: "stale" });
    else if (verdict === "hold") {
      blocked = true;
      plan.held.push(stored);
    } else {
      plan.deliver.push({ stored, injection });
      current = advance(current, stored.record, injection);
    }
  }
  return plan;
}
