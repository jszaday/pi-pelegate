import assert from "node:assert/strict";
import test from "node:test";
import { PELEGATE_ENVELOPE_NOTICE } from "./shared/envelope.ts";
import {
  blockedNotice,
  healthNotice,
  holderLossNotice,
  recoveryNotice,
  spendNotice,
} from "./status-attention.ts";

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

test("a notice about several agents comes from pelegate, never from an owner", () => {
  const agents = [{ label: "a", definition: "scout" }];
  for (const notice of [holderLossNotice(agents, ["holder_lost"], 5), recoveryNotice(agents, 5)])
    assert.ok(
      notice.content.startsWith(
        `<pelegate from="pelegate" kind="attention">\n${PELEGATE_ENVELOPE_NOTICE}\n`,
      ),
      notice.content,
    );
});

test("notices about a Claude Code agent offer neither its transcript nor resuming it", () => {
  const base = { label: "w", runId: "run", condition: "stale" as const, pendingMs: 1, nextMs: 1 };
  assert.match(healthNotice(base).content, /read_agent_transcript/);
  const stale = healthNotice({ ...base, claude: true }).content;
  assert.match(stale, /inspect_agent/);
  assert.doesNotMatch(stale, /read_agent_transcript/);
  const lost = holderLossNotice(
    [{ label: "a", definition: "scout", claude: true }],
    ["holder_lost"],
    5,
  ).content;
  assert.match(lost, /ran on Claude Code, so it cannot be resumed/);
  assert.doesNotMatch(lost, /Resume only|no session file/);
});

test("a handoff notice says the child is in a run and offers steer_agent and interrupt_agent", () => {
  const content = healthNotice({
    label: "w",
    runId: "run",
    condition: "handoff",
    pendingMs: 1,
    nextMs: 1,
    recordKind: "reply",
    busy: true,
  }).content;
  assert.match(content, /still in a run and has not read the record yet/);
  assert.match(content, /steer_agent sends more direction and cancels nothing/);
  assert.match(content, /interrupt_agent/);
  assert.match(content, /cancels the current operation/);
});

test("a reply handoff notice says the reply is still delivered, not re-answered", () => {
  const content = healthNotice({
    label: "w",
    runId: "run",
    condition: "handoff",
    pendingMs: 1,
    nextMs: 1,
    recordKind: "reply",
    busy: true,
  }).content;
  assert.match(content, /the reply already sent is still delivered, so do not re-answer it/);
  assert.doesNotMatch(content, /put the answer in the interrupt text/);
});

test("a handoff notice names defer_agent", () => {
  const content = healthNotice({
    label: "w",
    runId: "run",
    condition: "handoff",
    pendingMs: 1,
    nextMs: 1,
    recordKind: "reply",
    busy: true,
  }).content;
  assert.match(content, /defer_agent/);
});

test("a handoff notice for a quiet child does not claim it is busy", () => {
  const content = healthNotice({
    label: "w",
    runId: "run",
    condition: "handoff",
    pendingMs: 1,
    nextMs: 1,
    recordKind: "steer",
  }).content;
  assert.doesNotMatch(content, /still in a run/);
  assert.match(content, /no recent progress/);
  // A steer, not a reply, gets no await_owner answer guidance.
  assert.doesNotMatch(content, /re-answer/);
});
