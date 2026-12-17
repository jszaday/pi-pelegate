import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULTS } from "../settings/schema.ts";
import {
  assessHealth,
  attentionDue,
  handoffOverdue,
  inactivity,
  nextAttentionInterval,
  recordAttention,
  type HealthInput,
} from "./health.ts";

const s = DEFAULTS.health;
const T0 = 1_000_000;

const working: HealthInput = {
  liveness: "live",
  presentation: "working",
  activeRequestId: "req",
  lastActivityAt: T0,
  interruptPending: false,
  resultPending: false,
};

test("inactivity: stale exactly at the threshold, not before", () => {
  assert.deepEqual(inactivity(working, T0 + s.inactivityMs - 1, s), { stale: false });
  assert.deepEqual(inactivity(working, T0 + s.inactivityMs, s), {
    stale: true,
    inactiveMs: s.inactivityMs,
  });
});

test("inactivity: each herdsman exclusion keeps an agent from being stale", () => {
  const late = T0 + s.inactivityMs * 2;
  assert.equal(inactivity(working, late, s).stale, true, "control: the base case is stale");
  for (const patch of [
    { liveness: "finished" as const },
    { presentation: "blocked" as const },
    { activeRequestId: undefined },
    { pendingAskId: "ask" },
    { pendingApprovalId: "approval" },
    { interruptPending: true },
    { resultPending: true },
    { lastActivityAt: undefined },
    { lastActivityAt: late + 1 },
  ])
    assert.equal(inactivity({ ...working, ...patch }, late, s).stale, false, JSON.stringify(patch));
});

test("handoff overdue after the configured wait, never for a moot or future record", () => {
  const rec = { id: "r", kind: "request", createdAt: T0 };
  assert.equal(handoffOverdue(rec, T0 + s.handoffAttentionAfterMs - 1, s), false);
  assert.equal(handoffOverdue(rec, T0 + s.handoffAttentionAfterMs, s), true);
  assert.equal(handoffOverdue({ ...rec, moot: true }, T0 + s.handoffAttentionAfterMs, s), false);
  assert.equal(handoffOverdue({ ...rec, createdAt: T0 + 5 }, T0, s), false);
});

test("repeat schedule: first repeat, then halving, floored at the minimum", () => {
  // Unbounded, so the schedule itself is visible past health.attentionMaxAlerts.
  const s = { ...DEFAULTS.health, attentionMaxAlerts: 0 };
  const ep = "stale:req:1";
  assert.equal(nextAttentionInterval(undefined, ep, s), s.attentionFirstRepeatMs);
  let reminder = recordAttention(T0, ep, s.attentionFirstRepeatMs, undefined);
  assert.equal(reminder.nextAt, T0 + s.attentionFirstRepeatMs);
  const intervals: number[] = [];
  for (let i = 0; i < 8; i++) {
    const next = nextAttentionInterval(reminder, ep, s);
    intervals.push(next);
    reminder = recordAttention(reminder.nextAt, ep, next, reminder);
  }
  assert.equal(intervals[0], s.attentionFirstRepeatMs / s.attentionRepeatDivisor);
  assert.equal(intervals.at(-1), s.attentionRepeatMinMs);
  assert.ok(intervals.every((v, i) => i === 0 || v <= intervals[i - 1]!));
  // A different episode starts over.
  assert.equal(nextAttentionInterval(reminder, "other", s), s.attentionFirstRepeatMs);
});

test("repeat schedule honours the divisor setting", () => {
  const flat = { ...s, attentionRepeatDivisor: 1 };
  const reminder = recordAttention(T0, "e", flat.attentionFirstRepeatMs, undefined);
  assert.equal(nextAttentionInterval(reminder, "e", flat), flat.attentionFirstRepeatMs);
});

// herdsman #1285: one unresolved episode must not wake the owner without bound.
function alertsInOneDay(settings: typeof s): number[] {
  const day = 24 * 3600 * 1000;
  const ep = "stale:r1:0";
  let reminder: ReturnType<typeof recordAttention> | undefined;
  const sentAt: number[] = [];
  for (let now = 0; now < day; now += 1000) {
    if (!attentionDue(reminder, ep, now)) continue;
    sentAt.push(now);
    reminder = recordAttention(now, ep, nextAttentionInterval(reminder, ep, settings), reminder);
  }
  return sentAt;
}

test("#1285: an unresolved episode alerts at most health.attentionMaxAlerts times", () => {
  const alerts = alertsInOneDay(s);
  assert.equal(
    alerts.length,
    s.attentionMaxAlerts,
    `${alerts.length} owner wake-ups for one episode in 24 h`,
  );
});

test("#1285: the last allowed alert has no next reminder, earlier ones do", () => {
  const ep = "e";
  let reminder: ReturnType<typeof recordAttention> | undefined;
  for (let n = 1; n <= s.attentionMaxAlerts; n++) {
    const interval = nextAttentionInterval(reminder, ep, s);
    assert.equal(Number.isFinite(interval), n < s.attentionMaxAlerts, `alert ${n}`);
    reminder = recordAttention(n, ep, interval, reminder);
    assert.equal(reminder.count, n);
  }
  // A new episode starts a fresh allowance.
  assert.equal(attentionDue(reminder, "other", Number.MAX_SAFE_INTEGER), true);
  assert.equal(recordAttention(0, "other", 1, reminder).count, 1);
});

test("#1285 (negative control): attentionMaxAlerts 0 keeps repeating", () => {
  const alerts = alertsInOneDay({ ...s, attentionMaxAlerts: 0 });
  assert.ok(alerts.length > s.attentionMaxAlerts * 10, `${alerts.length} alerts`);
});

test("#1285: attentionMaxAlerts 1 sends only the first alert", () => {
  assert.deepEqual(alertsInOneDay({ ...s, attentionMaxAlerts: 1 }), [0]);
});

test("attentionDue: new episode is due; same episode waits for nextAt", () => {
  const reminder = recordAttention(T0, "e", 1000, undefined);
  assert.equal(attentionDue(undefined, "e", T0), true);
  assert.equal(attentionDue(reminder, "other", T0), true);
  assert.equal(attentionDue(reminder, "e", T0 + 999), false);
  assert.equal(attentionDue(reminder, "e", T0 + 1000), true);
});

test("assessHealth: nothing to report for a healthy agent", () => {
  assert.deepEqual(assessHealth(working, undefined, T0 + 1, s), { condition: "none" });
});

test("assessHealth: stale agent reports due, then waits per schedule", () => {
  const now = T0 + s.inactivityMs;
  const first = assessHealth(working, undefined, now, s);
  if (first.condition !== "stale") return assert.fail(`expected stale, got ${first.condition}`);
  assert.equal(first.due, true);
  assert.equal(first.episode, `stale:req:${T0}`);
  assert.equal(first.pendingMs, s.inactivityMs);
  const reminder = recordAttention(now, first.episode, first.intervalMs, undefined);
  const again = assessHealth(working, reminder, now + 1, s);
  assert.equal(again.condition === "none" ? undefined : again.due, false);
  const later = assessHealth(working, reminder, now + first.intervalMs, s);
  assert.equal(later.condition === "none" ? undefined : later.due, true);
});

test("assessHealth: handoff outranks stale; overdue interrupt outranks both", () => {
  const now = T0 + s.inactivityMs * 2;
  const unacknowledged = { id: "h", kind: "steer", createdAt: T0 };
  assert.equal(
    assessHealth({ ...working, unacknowledged }, undefined, now, s).condition,
    "handoff",
  );
  const interruptRecovery = {
    request_id: "req",
    phase: "awaiting_ack" as const,
    pending_ms: 70000,
    overdue: true,
  };
  const both = assessHealth({ ...working, unacknowledged, interruptRecovery }, undefined, now, s);
  assert.equal(both.condition, "interrupt");
});

test("assessHealth: a pending interrupt that is not overdue silences stale", () => {
  const now = T0 + s.inactivityMs * 2;
  const interruptRecovery = {
    request_id: "req",
    phase: "awaiting_settlement" as const,
    pending_ms: 1,
    overdue: false,
  };
  assert.deepEqual(assessHealth({ ...working, interruptRecovery }, undefined, now, s), {
    condition: "none",
  });
});
