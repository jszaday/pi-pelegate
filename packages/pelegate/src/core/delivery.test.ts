import assert from "node:assert/strict";
import test from "node:test";
import type { AnyKindDef } from "../kinds/contract.ts";
import { KINDS } from "../kinds/registry.ts";
import type { StoredRecord } from "../ports/records.ts";
import { inSequence, kindIndex, planDelivery, type DeliveryState } from "./delivery.ts";

const kinds = kindIndex(KINDS);
const uuid = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const REQ = uuid(1);
const ASK = uuid(2);
const env = (id: string) => ({
  version: 1 as const,
  id,
  runId: uuid(900),
  ownerSessionId: "o",
  scopeId: "s",
  label: "scout",
  createdAt: 1,
});

const request = (seq: number, id = REQ): StoredRecord => ({
  seq,
  record: { ...env(id), kind: "request", text: "t" },
});
const steer = (seq: number, id: string, requestId = REQ): StoredRecord => ({
  seq,
  record: { ...env(id), kind: "steer", requestId, text: "s" },
});
const interrupt = (seq: number, id: string, requestId = REQ): StoredRecord => ({
  seq,
  record: { ...env(id), kind: "interrupt", requestId, text: "i" },
});
const reply = (seq: number, id: string, askId = ASK): StoredRecord => ({
  seq,
  record: { ...env(id), kind: "reply", requestId: REQ, askId, text: "r" },
});
const result = (seq: number, id: string): StoredRecord => ({
  seq,
  record: {
    ...env(id),
    kind: "result",
    requestId: REQ,
    piSessionId: "p",
    outcome: "completed",
    completedAt: 1,
  },
});
const ask = (seq: number, id = ASK): StoredRecord => ({
  seq,
  record: { ...env(id), kind: "ask", requestId: REQ, piSessionId: "p", question: "q" },
});

const idle: DeliveryState = { idle: true, completionPending: false };
const running: DeliveryState = { idle: false, activeRequestId: REQ, completionPending: false };
const ids = (items: { stored: StoredRecord }[] | StoredRecord[]) =>
  items.map((i) => ("stored" in i ? i.stored.record.id : i.record.id));

test("an idle child takes the request, then a steer for it in the same pass", () => {
  const plan = planDelivery([steer(2, uuid(11)), request(1)], "child", kinds, idle, new Set());
  assert.deepEqual(ids(plan.deliver), [REQ, uuid(11)]);
  assert.deepEqual(
    plan.deliver.map((d) => d.injection),
    ["prompt", "steer"],
    "injection comes from the KindDef",
  );
  assert.deepEqual(plan.held, []);
  assert.deepEqual(plan.dropped, []);
});

test("a busy child holds a request, and everything after it keeps its place", () => {
  const second = uuid(3);
  const plan = planDelivery(
    [request(1, second), steer(2, uuid(11), second)],
    "child",
    kinds,
    running,
    new Set(),
  );
  assert.deepEqual(plan.deliver, []);
  assert.deepEqual(ids(plan.held), [second, uuid(11)]);
});

test("a steer for another or a settled assignment is dropped as stale, not held", () => {
  const other = steer(1, uuid(11), uuid(77));
  assert.deepEqual(
    planDelivery([other], "child", kinds, running, new Set()).dropped.map((d) => d.reason),
    ["stale"],
  );
  const settling = { ...running, completionPending: true };
  assert.deepEqual(
    planDelivery([steer(1, uuid(12))], "child", kinds, settling, new Set()).dropped.map(
      (d) => d.reason,
    ),
    ["stale"],
  );
  // Negative control: the same steer is delivered while the assignment is live.
  assert.deepEqual(
    ids(planDelivery([steer(1, uuid(12))], "child", kinds, running, new Set()).deliver),
    [uuid(12)],
  );
});

test("an interrupt is injected as an interrupt; a reply goes in as a steer", () => {
  const plan = planDelivery([interrupt(1, uuid(13))], "child", kinds, running, new Set());
  assert.equal(plan.deliver[0]?.injection, "interrupt");
  const awaitingReply: DeliveryState = { ...running, pendingAskId: ASK };
  const streaming = planDelivery([reply(1, uuid(14))], "child", kinds, awaitingReply, new Set());
  assert.deepEqual(
    ids(streaming.deliver),
    [uuid(14)],
    "a reply is accepted while the turn runs, as a steer (#545)",
  );
  assert.equal(streaming.deliver[0]?.injection, "steer");
  const quiet = planDelivery(
    [reply(1, uuid(14))],
    "child",
    kinds,
    { ...awaitingReply, idle: true },
    new Set(),
  );
  assert.deepEqual(ids(quiet.deliver), [uuid(14)]);
});

const approvalAnswer = (seq: number, id: string, approvalId: string): StoredRecord => ({
  seq,
  record: {
    ...env(id),
    kind: "approvalAnswer",
    requestId: REQ,
    decision: "approve",
    approvalId,
    decidedBy: "o",
  },
});
const PENDING = uuid(40);

test("an approval answer is never held behind an earlier prompt record, even mid-turn (R2)", () => {
  const state: DeliveryState = { ...running, pendingApprovalId: PENDING };
  const plan = planDelivery(
    [request(1, uuid(41)), approvalAnswer(2, uuid(42), PENDING)],
    "child",
    kinds,
    state,
    new Set(),
  );
  assert.deepEqual(ids(plan.held), [uuid(41)], "the queued prompt waits for the turn to end");
  assert.deepEqual(ids(plan.deliver), [uuid(42)], "the answer passes it");
  assert.equal(plan.deliver[0]?.injection, "answer");
  assert.deepEqual(plan.dropped, []);
});

test("an approval answer for another call is stale; after the answer the pending id is gone", () => {
  const state: DeliveryState = { ...running, pendingApprovalId: PENDING };
  const wrong = planDelivery(
    [approvalAnswer(1, uuid(43), uuid(99))],
    "child",
    kinds,
    state,
    new Set(),
  );
  assert.deepEqual(
    wrong.dropped.map((d) => d.reason),
    ["stale"],
  );
  const none = planDelivery(
    [approvalAnswer(1, uuid(44), PENDING)],
    "child",
    kinds,
    running,
    new Set(),
  );
  assert.deepEqual(
    none.dropped.map((d) => d.reason),
    ["stale"],
    "no call is held: stale",
  );
  const twice = planDelivery(
    [approvalAnswer(1, uuid(45), PENDING), approvalAnswer(2, uuid(46), PENDING)],
    "child",
    kinds,
    state,
    new Set(),
  );
  assert.deepEqual(ids(twice.deliver), [uuid(45)], "the first decision wins");
  assert.deepEqual(
    twice.dropped.map((d) => d.reason),
    ["stale"],
  );
});

test("a reply is stale unless it answers the pending ask", () => {
  const state: DeliveryState = { ...running, idle: true, pendingAskId: ASK };
  assert.deepEqual(
    planDelivery([reply(1, uuid(14), uuid(99))], "child", kinds, state, new Set()).dropped.map(
      (d) => d.reason,
    ),
    ["stale"],
  );
  assert.deepEqual(
    planDelivery(
      [reply(1, uuid(14))],
      "child",
      kinds,
      { ...state, pendingAskId: undefined },
      new Set(),
    ).dropped.length,
    1,
    "no pending ask: stale",
  );
  const twice = planDelivery(
    [reply(1, uuid(14)), reply(2, uuid(15))],
    "child",
    kinds,
    state,
    new Set(),
  );
  assert.deepEqual(ids(twice.deliver), [uuid(14)], "the question is answered once");
  assert.deepEqual(
    twice.dropped.map((d) => d.reason),
    ["stale"],
  );
});

test("processed ids and in-batch duplicates never deliver", () => {
  const dup = request(5);
  const plan = planDelivery(
    [request(1), dup, steer(2, uuid(11))],
    "child",
    kinds,
    idle,
    new Set([uuid(11)]),
  );
  assert.deepEqual(ids(plan.deliver), [REQ]);
  assert.deepEqual(plan.dropped.map((d) => d.reason).sort(), ["duplicate", "processed"]);
});

test("owner side: child-to-owner kinds notify in sequence regardless of owner state", () => {
  const records = [result(3, uuid(21)), ask(1), ask(2, uuid(22))];
  const plan = planDelivery(records, "owner", kinds, running, new Set());
  assert.deepEqual(ids(plan.deliver), [ASK, uuid(22), uuid(21)]);
  assert.ok(plan.deliver.every((d) => d.injection === "notify"));
  // Records for the other side are not this side's to deliver.
  const wrong = planDelivery([request(1)], "owner", kinds, idle, new Set());
  assert.deepEqual(
    wrong.dropped.map((d) => d.reason),
    ["not-recipient"],
  );
});

test("an unregistered kind is dropped, never delivered", () => {
  const registry = kindIndex(KINDS.filter((k: AnyKindDef) => k.name !== "steer"));
  const plan = planDelivery([steer(1, uuid(11))], "child", registry, running, new Set());
  assert.deepEqual(
    plan.dropped.map((d) => d.reason),
    ["unknown-kind"],
  );
});

test("behaviour follows the KindDef: changing a kind's injection changes the plan", () => {
  const steerDef = KINDS.find((k) => k.name === "steer")!;
  const asPrompt: AnyKindDef = {
    ...steerDef,
    delivery: { ...steerDef.delivery, injection: "prompt" },
  } as AnyKindDef;
  const registry = kindIndex(KINDS.map((k) => (k.name === "steer" ? asPrompt : k)));
  const plan = planDelivery([steer(1, uuid(11))], "child", registry, running, new Set());
  assert.deepEqual(ids(plan.held), [uuid(11)], "now it waits for an idle session");
});

// --- property-style: order independence and at-most-once ---------------------------------------

/** Small seeded PRNG so a failure reproduces from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function corpus(): StoredRecord[] {
  const records: StoredRecord[] = [request(1)];
  for (let i = 0; i < 12; i++) records.push(steer(2 + i, uuid(100 + i)));
  records.push(interrupt(14, uuid(200)), reply(15, uuid(201)));
  // Replays: the same ids again under later sequence numbers (at-least-once writes).
  records.push(steer(16, uuid(100)), request(17), steer(18, uuid(105)));
  // Records for the other side and for another assignment.
  records.push(result(19, uuid(300)), steer(20, uuid(301), uuid(77)));
  return records;
}

const plansFor = (records: StoredRecord[], state: DeliveryState, processed: Set<string>) =>
  planDelivery(records, "child", kinds, state, processed);

test("property: any input order yields the same deliverable sequence", () => {
  const base = corpus();
  const processed = new Set([uuid(103)]);
  for (const state of [idle, running, { ...running, idle: true, pendingAskId: ASK }]) {
    const expected = plansFor(inSequence(base, kinds), state, processed);
    let reordered = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const input = shuffled(base, rng(seed));
      if (ids(input).join() !== ids(base).join()) reordered++;
      const plan = plansFor(input, state, processed);
      assert.deepEqual(ids(plan.deliver), ids(expected.deliver), `seed ${seed}`);
      assert.deepEqual(ids(plan.held), ids(expected.held), `seed ${seed}`);
      assert.deepEqual(
        plan.dropped.map((d) => [d.stored.record.id, d.stored.seq, d.reason]),
        expected.dropped.map((d) => [d.stored.record.id, d.stored.seq, d.reason]),
        `seed ${seed}`,
      );
    }
    assert.ok(reordered > 150, "the shuffles actually reorder the input");
  }
});

test("property: delivered order follows sequence order, and an id never delivers twice", () => {
  const base = corpus();
  for (let seed = 1; seed <= 200; seed++) {
    const plan = plansFor(shuffled(base, rng(seed)), idle, new Set());
    const delivered = ids(plan.deliver);
    assert.equal(new Set(delivered).size, delivered.length, `seed ${seed}: duplicate delivery`);
    const seqs = plan.deliver.map((d) => d.stored.seq);
    assert.deepEqual(
      seqs,
      [...seqs].sort((a, b) => a - b),
      `seed ${seed}: out of order`,
    );
  }
});

test("property: nothing processed is ever delivered, however the input is ordered", () => {
  const base = corpus();
  const processed = new Set(base.slice(0, 6).map((r) => r.record.id));
  for (let seed = 1; seed <= 100; seed++) {
    const plan = plansFor(shuffled(base, rng(seed)), idle, processed);
    for (const id of ids(plan.deliver)) assert.equal(processed.has(id), false, `seed ${seed}`);
  }
});
