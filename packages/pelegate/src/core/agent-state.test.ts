// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: herdsman's agent-state projection cases rewritten for the mailbox lifecycle plus hc liveness and activity.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentState } from "../ports/records.ts";
import { DEFAULTS } from "../settings/schema.ts";
import {
  closableOnSettle,
  controlState,
  finishedAt,
  hidesFinished,
  interruptRecovery,
  mergeLifecycle,
  mergeStatus,
  normalizeActivity,
  presentationState,
  toViewRow,
  type ControlActivity,
  type HcFacts,
  type MailboxFacts,
} from "./agent-state.ts";

const settings = { ...DEFAULTS.delegation, ...DEFAULTS.health };
const NOW = 10_000_000;
const REQ = "22222222-2222-4222-8222-222222222222";

const state = (patch: Partial<AgentState> = {}): AgentState => ({
  version: 1,
  runId: "11111111-1111-4111-8111-111111111111",
  ownerSessionId: "o",
  scopeId: "s",
  label: "scout",
  piSessionId: "p",
  definition: "researcher",
  cwd: "/w",
  depth: 1,
  lifecycle: "running",
  activeRequestId: REQ,
  updatedAt: NOW,
  ...patch,
});
const mailbox = (patch: Partial<MailboxFacts> = {}, s: Partial<AgentState> = {}): MailboxFacts => ({
  state: state(s),
  completionPending: false,
  ...patch,
});
const hc = (patch: Partial<HcFacts> = {}): HcFacts => ({
  liveness: "live",
  activity: "working",
  ...patch,
});
const presentation = (m: MailboxFacts, h: HcFacts) => presentationState(mergeStatus(m, h), m);

test("controlState matches herdsman's agentControlState table", () => {
  // Oracle: herdsman core.test.ts "projects lifecycle and assignment state into control states".
  const cases: [ControlActivity, string | undefined, boolean, boolean, boolean, boolean, string][] =
    [
      ["idle", undefined, false, false, false, false, "settling"],
      ["done", undefined, false, false, false, false, "settling"],
      ["working", "request", false, false, false, false, "working"],
      ["blocked", "request", false, false, false, false, "blocked"],
      ["idle", "request", false, false, false, false, "unknown"],
      ["done", "request", false, false, false, false, "unknown"],
      ["working", undefined, false, false, false, false, "unknown"],
      ["blocked", undefined, false, false, false, false, "unknown"],
      ["unknown", undefined, false, false, false, false, "unknown"],
      ["working", "request", true, false, false, false, "settling"],
      ["idle", undefined, false, true, false, false, "settling"],
      ["idle", "request", false, false, true, false, "blocked"],
      ["unknown", "request", false, false, true, false, "unknown"],
      ["idle", undefined, false, false, false, true, "settling"],
    ];
  for (const [activity, active, completion, handoff, waiting, recovery, expected] of cases)
    assert.equal(
      controlState({
        activity,
        ...(active ? { activeRequestId: active } : {}),
        completionPending: completion,
        handoffPending: handoff,
        waitingForOwner: waiting,
        recoveryPending: recovery,
      }),
      expected,
      `${activity}/${active}/${completion}/${handoff}/${waiting}/${recovery}`,
    );
});

test("normalizeActivity keeps the four known states and maps the rest to unknown", () => {
  for (const a of ["idle", "working", "blocked", "done"] as const)
    assert.equal(normalizeActivity(a), a);
  for (const a of ["error", "unknown", "weird"]) assert.equal(normalizeActivity(a), "unknown");
});

test("mergeStatus: mailbox owns the assignment, hc owns liveness and attention", () => {
  const status = mergeStatus(
    mailbox({ task: "review", startedAt: 5, parentLabel: "boss" }, { terminalId: "t-old" }),
    hc({ activity: "blocked", blockedKind: "permission", terminalId: "t-new" }),
  );
  assert.equal(status.label, "scout");
  assert.equal(status.terminalId, "t-new", "hc's terminal wins");
  assert.equal(status.activeRequestId, REQ, "the mailbox's assignment is kept");
  assert.equal(status.lifecycle, "running");
  assert.equal(status.activity, "blocked");
  assert.equal(status.blockedKind, "permission");
  assert.equal(status.task, "review");
  assert.equal(status.parentLabel, "boss");
  assert.equal(status.depth, 1);
  const bare = mergeStatus(mailbox(), hc({ liveness: "unknown", activity: "unknown" }));
  assert.equal("terminalId" in bare, false, "absent fields are omitted, not undefined");
});

test("mergeLifecycle: a gone terminal ends an unsettled assignment but not a settled one", () => {
  for (const l of ["starting", "accepted", "running", "awaiting-owner"] as const) {
    assert.equal(mergeLifecycle(l, "finished"), "exited");
    assert.equal(mergeLifecycle(l, "removed"), "exited");
    assert.equal(mergeLifecycle(l, "live"), l);
    assert.equal(mergeLifecycle(l, "unknown"), l);
  }
  assert.equal(mergeLifecycle("settled", "removed"), "settled");
});

test("presentationState: live working agent, then each override", () => {
  assert.equal(presentation(mailbox(), hc()), "working");
  assert.equal(presentation(mailbox(), hc({ activity: "blocked" })), "blocked");
  assert.equal(presentation(mailbox(), hc({ activity: "idle" })), "unknown");
  assert.equal(presentation(mailbox(), hc({ liveness: "finished" })), "lost");
  assert.equal(presentation(mailbox(), hc({ liveness: "removed" })), "lost");
  assert.equal(presentation(mailbox(), hc({ liveness: "unknown" })), "unknown");
  assert.equal(presentation(mailbox({ completionPending: true }), hc()), "settling");
  assert.equal(
    presentation(
      mailbox(
        {},
        {
          resultError: {
            code: "write_failure",
            message: "m",
            requestId: REQ,
            attempts: 1,
            failedAt: 1,
          },
        },
      ),
      hc({ liveness: "finished" }),
    ),
    "settling",
    "a result that failed to persist outranks a lost terminal",
  );
  assert.equal(
    presentation(mailbox({}, { lifecycle: "starting" }), hc({ liveness: "unknown" })),
    "starting",
  );
});

test("presentationState: an ask makes the agent blocked, unless hc has not reported", () => {
  const asking = mailbox({}, { lifecycle: "awaiting-owner", pendingAskId: "ask" });
  assert.equal(presentation(asking, hc({ activity: "idle" })), "blocked");
  assert.equal(presentation(asking, hc({ activity: "unknown" })), "unknown");
});

test("presentationState: a held tool call makes the agent blocked, working or idle, never stale (R1)", () => {
  const held = mailbox(
    {},
    { pendingApproval: { id: "appr", tool: "bash", expiresAt: 99 }, lifecycle: "running" },
  );
  for (const activity of ["working", "idle"] as const)
    assert.equal(presentation(held, hc({ activity })), "blocked", activity);
  const free = mailbox({}, { lifecycle: "running" });
  assert.equal(presentation(free, hc({ activity: "working" })), "working", "negative control");
});

test("presentationState: a settled, delivered agent is done; an unacknowledged handoff settles", () => {
  // Replaces herdsman's "no assignment, idle agent settles", which left a finished child
  // showing "settling" forever and counted it as active in the header.
  const none = mailbox({}, { lifecycle: "settled", activeRequestId: undefined });
  assert.equal(presentation(none, hc({ activity: "idle" })), "done");
  assert.equal(presentation(none, hc({ activity: "unknown" })), "done");
  assert.equal(presentation(none, hc({ activity: "working" })), "unknown", "still working");
  const handoff = mailbox({ unacknowledged: { id: "h", kind: "steer", createdAt: 1 } });
  assert.equal(presentation(handoff, hc()), "settling");
  const steered = mailbox(
    { unacknowledged: { id: "h", kind: "steer", createdAt: 1 } },
    { lifecycle: "settled", activeRequestId: undefined },
  );
  assert.equal(presentation(steered, hc({ activity: "idle" })), "settling", "negative control");
});

test("presentationState: a closed terminal of a settled agent, or one a stop exited, is done", () => {
  const cases = [
    mailbox({}, { lifecycle: "settled", activeRequestId: undefined }),
    mailbox({}, { lifecycle: "exited", activeRequestId: undefined, stoppingAt: NOW }),
  ];
  for (const m of cases) {
    assert.equal(presentation(m, hc({ liveness: "removed", activity: "unknown" })), "done");
    assert.equal(presentation(m, hc({ liveness: "finished", activity: "unknown" })), "done");
  }
  // An unsettled assignment whose terminal vanished is still lost.
  assert.equal(presentation(mailbox(), hc({ liveness: "removed" })), "lost");
  // A result not yet delivered outranks done.
  const pending = mailbox(
    { completionPending: true },
    { lifecycle: "settled", activeRequestId: undefined },
  );
  assert.equal(presentation(pending, hc({ liveness: "removed" })), "settling");
});

test("presentationState: a crashed agent (exited without a stop, synthetic result delivered) is lost", () => {
  const crashed = mailbox({}, { lifecycle: "exited", activeRequestId: undefined });
  assert.equal(presentation(crashed, hc({ liveness: "removed", activity: "unknown" })), "lost");
  assert.equal(presentation(crashed, hc({ liveness: "finished", activity: "unknown" })), "lost");
});

test("finishedAt: only a settled or exited agent whose result the owner acknowledged", () => {
  const done = mailbox({}, { lifecycle: "settled", activeRequestId: undefined, updatedAt: 42 });
  assert.equal(finishedAt(done), 42);
  assert.equal(mergeStatus(done, hc({ activity: "idle" })).finishedAt, 42);
  assert.equal(finishedAt(mailbox({}, { lifecycle: "exited", activeRequestId: undefined })), NOW);
  const not: [string, MailboxFacts][] = [
    ["running", mailbox()],
    ["active request", mailbox({}, { lifecycle: "settled" })],
    [
      "result not acknowledged",
      mailbox({ completionPending: true }, { lifecycle: "settled", activeRequestId: undefined }),
    ],
    [
      "pending ask",
      mailbox({}, { lifecycle: "awaiting-owner", activeRequestId: undefined, pendingAskId: "a" }),
    ],
    [
      "steer waiting",
      mailbox(
        { unacknowledged: { id: "h", kind: "steer", createdAt: 1 } },
        { lifecycle: "settled", activeRequestId: undefined },
      ),
    ],
  ];
  for (const [why, m] of not) {
    assert.equal(finishedAt(m), undefined, why);
    assert.equal("finishedAt" in mergeStatus(m, hc()), false, why);
  }
  // A settled agent's own children do not hold it open: closing it reaps them.
  const withKids = mailbox(
    { waitingForChildren: true },
    { lifecycle: "settled", activeRequestId: undefined, updatedAt: 7 },
  );
  assert.equal(finishedAt(withKids), 7);
});

test("hidesFinished: after the linger time, unless finished agents are shown", () => {
  const ui = { showFinishedAgents: false, finishedRowLingerMs: 1000 };
  assert.equal(hidesFinished({ finishedAt: NOW - 1000 }, NOW, ui), true);
  assert.equal(hidesFinished({ finishedAt: NOW - 999 }, NOW, ui), false, "still lingering");
  assert.equal(hidesFinished({}, NOW, ui), false, "not finished");
  assert.equal(
    hidesFinished({ finishedAt: NOW - 1000 }, NOW, { ...ui, showFinishedAgents: true }),
    false,
  );
  assert.equal(hidesFinished({ finishedAt: NOW }, NOW, { ...ui, finishedRowLingerMs: 0 }), true);
});

test("closableOnSettle: a finished agent whose terminal hc still holds", () => {
  assert.equal(closableOnSettle({ finishedAt: 1, liveness: "live" }), true);
  assert.equal(closableOnSettle({ finishedAt: 1, liveness: "finished" }), true);
  assert.equal(closableOnSettle({ finishedAt: 1, liveness: "removed" }), false);
  assert.equal(closableOnSettle({ finishedAt: 1, liveness: "unknown" }), false);
  assert.equal(closableOnSettle({ liveness: "live" }), false);
});

test("presentationState: waiting on child work blocks an idle parent only", () => {
  const waiting = mailbox({ waitingForChildren: true });
  assert.equal(presentation(waiting, hc({ activity: "idle" })), "blocked");
  assert.equal(presentation(waiting, hc({ activity: "working" })), "working");
  assert.equal(presentation(mailbox(), hc({ activity: "idle" })), "unknown", "negative control");
});

test("interruptRecovery: phases and the overdue boundary", () => {
  const grace = settings.interruptRecoveryGraceMs;
  const acked = { recordId: "i", requestId: REQ, acceptedAt: NOW - grace };
  assert.deepEqual(
    interruptRecovery(
      {
        unacknowledgedInterrupt: { id: "i", kind: "interrupt", requestId: REQ, createdAt: NOW - 5 },
      },
      NOW,
      settings,
    ),
    { request_id: REQ, phase: "awaiting_ack", pending_ms: 5, overdue: false },
  );
  const settlement = interruptRecovery({ pendingInterrupt: acked }, NOW, settings);
  assert.equal(settlement?.phase, "awaiting_settlement");
  assert.equal(settlement?.overdue, true, "exactly the grace period is overdue");
  assert.equal(
    interruptRecovery(
      { pendingInterrupt: { ...acked, acceptedAt: NOW - grace + 1 } },
      NOW,
      settings,
    )?.overdue,
    false,
  );
  const continuation = interruptRecovery(
    { pendingInterrupt: { ...acked, acceptedAt: 0, settledAt: NOW - 10 } },
    NOW,
    settings,
  );
  assert.equal(continuation?.phase, "awaiting_continuation");
  assert.equal(continuation?.pending_ms, 10, "age counts from settlement");
});

test("interruptRecovery: nothing without a marker or an interrupt record; unverified adds a diagnostic", () => {
  assert.equal(interruptRecovery({}, NOW, settings), undefined);
  assert.equal(
    interruptRecovery(
      { unacknowledgedInterrupt: { id: "s", kind: "steer", createdAt: 1 } },
      NOW,
      settings,
    ),
    undefined,
    "a steer is not an interrupt",
  );
  const marker = { recordId: "i", requestId: REQ, acceptedAt: NOW };
  assert.match(
    interruptRecovery({ pendingInterrupt: marker, retainedUnverified: true }, NOW, settings)
      ?.diagnostic ?? "",
    /do not replay/,
  );
  assert.equal(
    interruptRecovery({ pendingInterrupt: marker }, NOW, settings)?.diagnostic,
    undefined,
  );
});

test("interruptRecovery: a clock behind the marker gives zero age, not a negative one", () => {
  const marker = { recordId: "i", requestId: REQ, acceptedAt: NOW + 1000 };
  assert.equal(interruptRecovery({ pendingInterrupt: marker }, NOW, settings)?.pending_ms, 0);
});

test("toViewRow: a working row carries its request; recovery and staleness appear", () => {
  const status = mergeStatus(mailbox({ task: "t", startedAt: 3 }), hc());
  const row = toViewRow(status, mailbox({ task: "t", startedAt: 3 }), NOW, settings, {
    model: "m",
    contextPercent: 12,
  });
  assert.equal(row.state, "working");
  assert.equal(row.activeRequestId, REQ);
  assert.equal(row.model, "m");
  assert.equal(row.contextPercent, 12);
  assert.equal(row.task, "t");
  assert.equal(row.startedAt, 3);
  assert.equal("stale" in row, false);

  const old = mailbox({}, { lastActivityAt: NOW - settings.inactivityMs });
  const staleRow = toViewRow(mergeStatus(old, hc()), old, NOW, settings);
  assert.equal(staleRow.stale, true);
  assert.equal(staleRow.inactiveMs, settings.inactivityMs);

  const interrupting = mailbox(
    {},
    {
      lastActivityAt: NOW - settings.inactivityMs,
      pendingInterrupt: { recordId: "i", requestId: REQ, acceptedAt: NOW - 1 },
    },
  );
  const irow = toViewRow(mergeStatus(interrupting, hc()), interrupting, NOW, settings);
  assert.equal(irow.interruptRecovery?.phase, "awaiting_settlement");
  assert.equal("stale" in irow, false, "an interrupt in flight is not inactivity");

  const unread = mailbox({ unacknowledged: { id: "i", kind: "interrupt", createdAt: NOW - 1 } });
  const urow = toViewRow(mergeStatus(unread, hc()), unread, NOW, settings);
  assert.equal(urow.interruptRecovery?.phase, "awaiting_ack");

  const held = mailbox({}, { pendingApproval: { id: "appr", tool: "bash", expiresAt: 99 } });
  const hrow = toViewRow(mergeStatus(held, hc()), held, NOW, settings);
  assert.deepEqual(hrow.pendingApproval, { id: "appr", tool: "bash", expiresAt: 99 });
});

test("toViewRow: no recovery or request for a settling or lost agent", () => {
  const m = mailbox(
    { completionPending: true },
    { pendingInterrupt: { recordId: "i", requestId: REQ, acceptedAt: 1 } },
  );
  const row = toViewRow(mergeStatus(m, hc()), m, NOW, settings);
  assert.equal(row.state, "settling");
  assert.equal(row.interruptRecovery, undefined);
  assert.equal(row.activeRequestId, undefined);
  const failed = mailbox(
    {},
    {
      resultError: {
        code: "write_failure",
        message: "disk full",
        requestId: REQ,
        attempts: 3,
        failedAt: 1,
      },
      pendingInterrupt: { recordId: "i", requestId: REQ, acceptedAt: 1 },
    },
  );
  assert.equal(
    toViewRow(mergeStatus(failed, hc()), failed, NOW, settings).interruptRecovery,
    undefined,
    "a run whose result failed is not recovering from an interrupt",
  );
  const lost = toViewRow(
    mergeStatus(mailbox(), hc({ liveness: "finished" })),
    mailbox(),
    NOW,
    settings,
  );
  assert.equal(lost.state, "lost");
});
