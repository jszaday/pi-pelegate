import assert from "node:assert/strict";
import test from "node:test";
import { blockedNotice, healthNotice, spendNotice } from "./status-attention.ts";

// herdsman #1285: the last allowed reminder (nextMs Infinity) says so and where the state stays visible.
const LAST = /last reminder for this condition[\s\S]*list_agents/;

test("attention notices name the next reminder, or say the last one is the last", () => {
  const base = { label: "w", runId: "run", requestId: "req" };
  const notices = (nextMs: number) => [
    healthNotice({ ...base, condition: "stale", pendingMs: 1, nextMs }),
    blockedNotice({ ...base, blockedMs: 1, nextMs }),
    spendNotice({ ...base, ceiling: "turns", actual: 2, limit: 1, interrupted: true, nextMs }),
  ];
  for (const notice of notices(60_000)) {
    assert.match(notice.content, /Next reminder if unresolved: ~1m 0s/);
    assert.doesNotMatch(notice.content, LAST);
  }
  for (const notice of notices(Infinity)) {
    assert.match(notice.content, LAST);
    assert.doesNotMatch(notice.content, /Next reminder/);
  }
});

test("the last health alert's details carry no nextReminderMs; earlier ones do", () => {
  const input = {
    label: "w",
    runId: "run",
    requestId: "req",
    condition: "stale" as const,
    pendingMs: 1,
  };
  const details = (nextMs: number) =>
    healthNotice({ ...input, nextMs }).details as Record<string, unknown>;
  assert.equal(details(60_000).nextReminderMs, 60_000);
  assert.ok(!Object.hasOwn(details(Infinity), "nextReminderMs"));
  assert.ok(!JSON.stringify(details(Infinity)).includes("nextReminderMs"));
});
