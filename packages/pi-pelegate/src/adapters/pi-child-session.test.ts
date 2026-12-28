import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SettledInfo } from "@jszaday/pelegate/ports/runtime";
import { PiChildSession, type PiChildHost, sessionUsageTotals } from "./pi-child-session.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => void;

class FakePi {
  readonly handlers = new Map<string, Set<Handler>>();
  readonly sent: { text: string; options: unknown }[] = [];
  readonly entries: { customType: string; data: unknown }[] = [];
  on(name: string, handler: Handler): () => void {
    const set = this.handlers.get(name) ?? new Set();
    set.add(handler);
    this.handlers.set(name, set);
    return () => set.delete(handler);
  }
  sendUserMessage(text: string, options?: unknown): void {
    this.sent.push({ text, options });
  }
  appendEntry(customType: string, data?: unknown): void {
    this.entries.push({ customType, data });
  }
  readonly hidden: { message: unknown; options: unknown }[] = [];
  sendMessage(message: unknown, options?: unknown): void {
    this.hidden.push({ message, options });
  }
  emit(name: string, event: unknown, ctx: ExtensionContext): void {
    for (const handler of this.handlers.get(name) ?? []) handler(event, ctx);
  }
  count(): number {
    return [...this.handlers.values()].reduce((n, set) => n + set.size, 0);
  }
}

interface CtxState {
  idle: boolean;
  aborts: number;
  usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
}

function fakeCtx(state: CtxState, overrides: Record<string, unknown> = {}): ExtensionContext {
  return {
    isIdle: () => state.idle,
    abort: () => {
      state.aborts += 1;
    },
    getContextUsage: () => state.usage,
    model: { provider: "anthropic", id: "sonnet" },
    thinkingLevel: "high",
    sessionManager: {
      getSessionId: () => "sess-1",
      getSessionFile: () => "/sessions/a.jsonl",
    },
    ...overrides,
  } as unknown as ExtensionContext;
}

const setup = () => {
  const pi = new FakePi();
  const state: CtxState = { idle: true, aborts: 0, usage: undefined };
  const ctx = fakeCtx(state);
  const session = new PiChildSession(pi as unknown as PiChildHost);
  return { pi, state, ctx, session };
};

test("child session: a text queued after the abort is still queued when that run settles", () => {
  const { pi, state, session } = setup();
  const signal = { aborted: false };
  const ctx = fakeCtx(state, { signal, hasPendingMessages: () => true });
  pi.emit("session_start", { reason: "startup" }, ctx);
  state.idle = false;
  const seen: string[] = [];
  const send = (text: string) =>
    session.sendUserMessage(text, "steer", undefined, (taken) => seen.push(`${text} ${taken}`));
  assert.equal(send("before"), "queued");
  signal.aborted = true;
  send("after");
  pi.emit("agent_settled", { aborted: true }, ctx);
  assert.deepEqual(seen, ["before false"]);
  pi.emit("message_end", { message: { role: "user", content: "after" } }, ctx);
  assert.deepEqual(seen, ["before false", "after true"]);
});

/** A busy session, and what the receipts of texts sent to it said. */
const busy = (extra: Record<string, unknown> = {}) => {
  const { pi, state, session } = setup();
  const signal = { aborted: false };
  const ctx = fakeCtx(state, { signal, hasPendingMessages: () => true, ...extra });
  pi.emit("session_start", { reason: "startup" }, ctx);
  state.idle = false;
  const seen: string[] = [];
  const send = (text: string) =>
    session.sendUserMessage(text, "steer", undefined, (taken) => seen.push(`${text} ${taken}`));
  const entered = (content: string) =>
    pi.emit("message_end", { message: { role: "user", content } }, ctx);
  const settle = (aborted: boolean) => pi.emit("agent_settled", { aborted }, ctx);
  return { pi, state, session, signal, seen, send, entered, settle };
};

test("child session: a text sent to an idle session is taken only once it enters it", () => {
  const b = busy();
  b.state.idle = true;
  assert.equal(b.send("alpha"), "queued");
  assert.deepEqual(b.seen, []);
  b.entered("alpha");
  assert.deepEqual(b.seen, ["alpha true"]);
});

test("child session: a message is matched to the queued text that is exactly it first", () => {
  const b = busy();
  b.send("go");
  b.send("go on");
  b.entered("go on");
  assert.deepEqual(b.seen, ["go on true"]);
});

test("child session: after an unrecognised user message an abort cannot say what was removed", () => {
  const b = busy();
  b.send("alpha");
  b.entered("another handler rewrote this");
  b.settle(true);
  assert.deepEqual(b.seen, ["alpha undefined"]);
});

test("child session: a text queued after an abort is removed by the next if pi holds nothing", () => {
  const b = busy({ hasPendingMessages: () => false });
  b.signal.aborted = true;
  b.send("late");
  b.settle(true);
  assert.deepEqual(b.seen, ["late false"]);
});

test("child session: a text pi refused at once is forgotten", () => {
  const b = busy();
  b.pi.sendUserMessage = () => {
    throw new Error("refused");
  };
  assert.throws(() => b.send("alpha"), /refused/);
  b.settle(true);
  assert.deepEqual(b.seen, []);
});

const assistantTurn = (outcome: string, content: unknown, extra: Record<string, unknown> = {}) => ({
  type: "turn_end",
  outcome,
  message: { role: "assistant", content, ...extra },
});

test("child session: before any event the context-bound calls say what to do", () => {
  const { session } = setup();
  assert.throws(() => session.sendUserMessage("x", "prompt"), /has not delivered a session event/);
  assert.throws(() => session.sessionId(), /Wait for session_start, or run \/reload/);
  assert.equal(session.isIdle(), true);
  assert.equal(session.model(), undefined);
  assert.equal(session.sessionFile(), undefined);
  session.abort();
});

test("child session: the context from any event is used afterwards", () => {
  const { pi, ctx, session, state } = setup();
  pi.emit("session_start", { reason: "startup" }, ctx);
  assert.equal(session.sessionId(), "sess-1");
  assert.equal(session.sessionFile(), "/sessions/a.jsonl");
  assert.deepEqual(session.model(), { id: "anthropic/sonnet", thinking: "high" });
  state.usage = { tokens: 10, contextWindow: 100, percent: 10 };
  assert.deepEqual(session.contextUsage(), { tokens: 10, contextWindow: 100, percent: 10 });
  const next = fakeCtx(state, {
    sessionManager: { getSessionId: () => "sess-2", getSessionFile: () => undefined },
  });
  pi.emit("turn_start", {}, next);
  assert.equal(session.sessionId(), "sess-2", "the latest context wins");
  assert.equal(session.sessionFile(), undefined);
});

test("child session: every injection names deliverAs, which pi applies only while a run streams", () => {
  const { pi, ctx, session, state } = setup();
  pi.emit("session_start", {}, ctx);
  session.sendUserMessage("idle prompt", "prompt");
  state.idle = false;
  session.sendUserMessage("busy prompt", "prompt");
  session.sendUserMessage("busy steer", "steer");
  state.idle = true;
  session.sendUserMessage("idle steer", "steer");
  assert.deepEqual(pi.sent, [
    { text: "idle prompt", options: { deliverAs: "followUp" } },
    { text: "busy prompt", options: { deliverAs: "followUp" } },
    { text: "busy steer", options: { deliverAs: "steer" } },
    { text: "idle steer", options: { deliverAs: "steer" } },
  ]);
});

test("child session: abort and appendEntry reach pi", () => {
  const { pi, ctx, session, state } = setup();
  pi.emit("session_start", {}, ctx);
  session.abort();
  session.appendEntry("pelegate-agent-context-retired", { sessionId: "sess-1" });
  assert.equal(state.aborts, 1);
  assert.deepEqual(pi.entries, [
    { customType: "pelegate-agent-context-retired", data: { sessionId: "sess-1" } },
  ]);
});

test("child session: settle carries the final assistant text from every text block", () => {
  const { pi, ctx, session, state } = setup();
  state.usage = { tokens: 5, contextWindow: 50, percent: 10 };
  const seen: SettledInfo[] = [];
  session.onSettled((info) => seen.push(info));
  pi.emit("agent_start", {}, ctx);
  pi.emit("turn_end", assistantTurn("completed", "intermediate"), ctx);
  pi.emit(
    "turn_end",
    assistantTurn("completed", [
      { type: "text", text: "part one" },
      { type: "toolCall", name: "x" },
      { type: "text", text: "part two" },
    ]),
    ctx,
  );
  pi.emit("agent_settled", { aborted: false }, ctx);
  assert.deepEqual(seen, [
    {
      aborted: false,
      finalText: "part one\npart two",
      contextUsage: { tokens: 5, contextWindow: 50, percent: 10 },
    },
  ]);
});

test("child session: an error turn discards its partial text and carries the cause", () => {
  const { pi, ctx, session } = setup();
  const seen: SettledInfo[] = [];
  session.onSettled((info) => seen.push(info));
  pi.emit("agent_start", {}, ctx);
  pi.emit("turn_end", assistantTurn("error", "partial", { errorMessage: "429 rate limit" }), ctx);
  pi.emit("agent_settled", { aborted: false }, ctx);
  assert.equal(seen[0]!.finalText, undefined);
  assert.equal(seen[0]!.error, "429 rate limit");
  pi.emit("turn_end", assistantTurn("error", "", {}), ctx);
  pi.emit("agent_settled", { aborted: false }, ctx);
  assert.match(seen[1]!.error!, /without a message/);
});

test("child session: a later run does not inherit an earlier failure, and a retry supersedes it", () => {
  const { pi, ctx, session } = setup();
  const seen: SettledInfo[] = [];
  session.onSettled((info) => seen.push(info));
  pi.emit("agent_start", {}, ctx);
  pi.emit("turn_end", assistantTurn("error", "", { errorMessage: "boom" }), ctx);
  pi.emit("turn_end", assistantTurn("completed", "recovered"), ctx);
  pi.emit("agent_settled", { aborted: false }, ctx);
  assert.equal(seen[0]!.error, undefined);
  assert.equal(seen[0]!.finalText, "recovered");
  pi.emit("agent_start", {}, ctx);
  pi.emit("agent_settled", { aborted: true }, ctx);
  assert.deepEqual(seen[1], { aborted: true });
});

/** Like `emit`, but returns what pi would get back from the first handler that returned one. */
function emitResult(pi: FakePi, name: string, event: unknown, ctx: ExtensionContext): unknown {
  for (const handler of pi.handlers.get(name) ?? []) {
    const out = (handler as (e: unknown, c: ExtensionContext) => unknown)(event, ctx);
    if (out !== undefined) return out;
  }
  return undefined;
}

test("child session: compaction is reported except manual, and listeners unsubscribe", () => {
  const { pi, ctx, session } = setup();
  const reasons: string[] = [];
  const off = session.onBeforeCompact((r) => void reasons.push(r));
  pi.emit("session_before_compact", { reason: "manual", willRetry: false }, ctx);
  pi.emit("session_before_compact", { reason: "threshold", willRetry: false }, ctx);
  pi.emit("session_before_compact", { reason: "overflow", willRetry: true }, ctx);
  off();
  pi.emit("session_before_compact", { reason: "overflow", willRetry: true }, ctx);
  assert.deepEqual(reasons, ["threshold", "overflow"]);
});

test("child session: pi gets { cancel: true } only when a listener cancels, never for manual", () => {
  const { pi, ctx, session } = setup();
  const seen: [string, boolean][] = [];
  session.onBeforeCompact((reason, willRetry) => {
    seen.push([reason, willRetry]);
    return reason === "threshold" ? { cancel: true } : undefined;
  });
  assert.deepEqual(
    emitResult(pi, "session_before_compact", { reason: "threshold", willRetry: false }, ctx),
    { cancel: true },
  );
  assert.equal(
    emitResult(pi, "session_before_compact", { reason: "overflow", willRetry: true }, ctx),
    undefined,
    "negative control: an overflow decision does not cancel",
  );
  assert.equal(
    emitResult(pi, "session_before_compact", { reason: "manual", willRetry: false }, ctx),
    undefined,
    "negative control: manual compaction is never offered to listeners",
  );
  assert.deepEqual(seen, [
    ["threshold", false],
    ["overflow", true],
  ]);
});

const GUIDANCE = {
  customType: "pelegate-agent-context-retired",
  content: "hand off now",
  details: { sessionId: "sess-1" },
};

test("child session: the context event appends the guidance once and keeps the messages", () => {
  const { pi, ctx, session } = setup();
  let pending: typeof GUIDANCE | undefined = GUIDANCE;
  session.onContext(() => {
    const out = pending;
    pending = undefined;
    return out;
  });
  const before = [{ role: "user", content: "hi" }];
  const out = emitResult(pi, "context", { messages: before }, ctx) as {
    messages: Record<string, unknown>[];
  };
  assert.equal(out.messages.length, 2);
  assert.deepEqual(out.messages[0], before[0]);
  assert.deepEqual(
    { ...out.messages[1], timestamp: undefined },
    {
      role: "custom",
      customType: GUIDANCE.customType,
      content: GUIDANCE.content,
      display: false,
      details: GUIDANCE.details,
      timestamp: undefined,
    },
  );
  assert.equal(emitResult(pi, "context", { messages: before }, ctx), undefined, "nothing pending");
  pending = GUIDANCE;
  assert.equal(
    emitResult(pi, "context", { messages: [...before, { role: "custom", ...GUIDANCE }] }, ctx),
    undefined,
    "negative control: guidance already in the request is not added twice",
  );
});

test("child session: sendHidden stores a hidden message without a turn, and a compaction failure is reported", () => {
  const { pi, ctx, session } = setup();
  session.sendHidden(GUIDANCE);
  assert.deepEqual(pi.hidden, [
    {
      message: {
        customType: GUIDANCE.customType,
        content: GUIDANCE.content,
        display: false,
        details: GUIDANCE.details,
      },
      options: { triggerTurn: false },
    },
  ]);
  const failed: string[] = [];
  session.onCompactFailed((r) => failed.push(r));
  pi.emit("session_compact_failed", { reason: "overflow" }, ctx);
  pi.emit("session_compact_failed", { reason: "manual" }, ctx);
  assert.deepEqual(failed, ["overflow"]);
});

test("child session: guidance is visible only from the latest compaction's first kept entry on", () => {
  const { pi, session, state } = setup();
  let parent: string | null = null;
  const link = <T extends { id: string }>(e: T) => {
    const linked = { ...e, parentId: parent, timestamp: "2026-01-01T00:00:00.000Z" };
    parent = e.id;
    return linked;
  };
  const entry = (id: string) =>
    link({ id, type: "message", message: { role: "user", content: "hi", timestamp: 1 } });
  const guided = (parentId: string | null) => {
    parent = parentId;
    return link({
      id: "g",
      type: "custom_message",
      customType: GUIDANCE.customType,
      content: "retire",
      display: false,
      details: GUIDANCE.details,
    });
  };
  const compaction = (id: string, firstKeptEntryId: string) =>
    link({ id, type: "compaction", summary: "s", firstKeptEntryId, tokensBefore: 1 });
  const branch: unknown[] = [entry("a"), guided("a"), entry("b")];
  const ctx = fakeCtx(state, {
    sessionManager: {
      getSessionId: () => "sess-1",
      getSessionFile: () => "/sessions/a.jsonl",
      getBranch: () => branch,
    },
  });
  pi.emit("session_start", {}, ctx);
  assert.equal(session.guidanceVisible(GUIDANCE.customType, "sess-1"), true);
  assert.equal(session.guidanceVisible(GUIDANCE.customType, "other"), false, "another session");
  branch.push(compaction("c", "b"));
  assert.equal(session.guidanceVisible(GUIDANCE.customType, "sess-1"), false, "summarized away");
  parent = null;
  branch.splice(0, branch.length, entry("a"), guided("a"), compaction("c", "g"));
  assert.equal(
    session.guidanceVisible(GUIDANCE.customType, "sess-1"),
    true,
    "kept by the compaction",
  );
  // A context edit that omits the guidance from the model's context makes it invisible (pi applies it).
  branch.push(link({ id: "e", type: "context_edit", targetId: "g", replacement: null }));
  assert.equal(
    session.guidanceVisible(GUIDANCE.customType, "sess-1"),
    false,
    "edited out of the model's context",
  );
});

test("child session: dispose detaches every pi handler and silences listeners (negative control)", () => {
  const { pi, ctx, session } = setup();
  assert.ok(pi.count() > 0);
  const seen: SettledInfo[] = [];
  session.onSettled((info) => seen.push(info));
  session.dispose();
  session.dispose();
  assert.equal(pi.count(), 0);
  pi.emit("agent_settled", { aborted: false }, ctx);
  assert.deepEqual(seen, []);
});

test("child session: usage sums the whole session file the way pi's footer does", () => {
  const { pi, state, session } = setup();
  assert.equal(session.sessionUsage(), undefined, "no context yet: unknown, not zero");
  const u = (n: number) => ({
    input: n,
    output: 2 * n,
    cacheRead: 3 * n,
    cacheWrite: 4 * n,
    cost: { total: n / 10 },
  });
  const entries = [
    { type: "message", message: { role: "user", content: "hi" } },
    { type: "message", message: { role: "assistant", usage: u(1) } },
    { type: "message", message: { role: "toolResult", usage: u(10) } },
    { type: "message", message: { role: "toolResult" } },
    { type: "usage", usage: u(100) },
    { type: "compaction", usage: u(1000) },
    { type: "branch_summary" },
    { type: "custom", usage: u(99999) },
  ];
  pi.emit(
    "session_start",
    { reason: "startup" },
    fakeCtx(state, {
      sessionManager: { getSessionId: () => "s", getLeafId: () => "l", getEntries: () => entries },
    }),
  );
  const total = session.sessionUsage()!;
  assert.equal(total.input, 1111);
  assert.equal(total.output, 2222);
  assert.equal(total.cacheRead, 3333);
  assert.equal(total.cacheWrite, 4444);
  assert.ok(Math.abs(total.cost - 111.1) < 1e-9, String(total.cost));
});

test("child session: usage ignores malformed numbers instead of publishing NaN", () => {
  const total = sessionUsageTotals([
    { type: "message", message: { role: "assistant", usage: { input: "x", output: -1 } } },
  ]);
  assert.deepEqual(total, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
});

test("child session: fractional token counts are rounded, so the state schema accepts them", () => {
  const total = sessionUsageTotals([
    {
      type: "usage",
      usage: { input: 1.4, output: 2.6, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
    },
  ]);
  assert.deepEqual(total, { input: 1, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0.5 });
});

test("child session: usage is re-summed only when the session's leaf or entry count changes", () => {
  const { pi, state, session } = setup();
  let reads = 0;
  let leaf = "l1";
  const entries: unknown[] = [
    {
      type: "usage",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    },
  ];
  pi.emit(
    "session_start",
    { reason: "startup" },
    fakeCtx(state, {
      sessionManager: {
        getSessionId: () => "s",
        getLeafId: () => leaf,
        getEntryCount: () => entries.length,
        getEntries: () => {
          reads += 1;
          return [...entries];
        },
      },
    }),
  );
  assert.equal(session.sessionUsage()?.input, 1);
  assert.equal(session.sessionUsage()?.input, 1);
  assert.equal(reads, 1, "an unchanged session is not walked again");
  entries.push(entries[0]);
  leaf = "l2";
  assert.equal(session.sessionUsage()?.input, 2, "a new entry is counted");
  assert.equal(reads, 2);
});

test("child session: before settle, a nudge becomes one custom message and a continuation", () => {
  const { pi, ctx, session } = setup();
  const calls: string[] = [];
  let nudge: string | undefined = "wait for bg3";
  session.onBeforeSettle(() => {
    calls.push("asked");
    return nudge;
  });
  const entries = [{ type: "custom", customType: "other" }];
  const handler = [...(pi.handlers.get("agent_before_settle") ?? [])][0] as (
    event: unknown,
    ctx: ExtensionContext,
  ) => unknown;
  assert.deepEqual(handler({ entries, outcome: "completed" }, ctx), {
    entries: [
      ...entries,
      {
        type: "custom_message",
        customType: "pelegate-background-tasks",
        content: "wait for bg3",
        display: true,
      },
    ],
    continue: true,
  });
  nudge = undefined;
  assert.equal(
    handler({ entries, outcome: "completed" }, ctx),
    undefined,
    "no nudge: the run settles",
  );
  assert.deepEqual(calls, ["asked", "asked"]);
});

test("child session: a throwing nudge listener never blocks the settle; dispose detaches it", () => {
  const { pi, ctx, session } = setup();
  session.onBeforeSettle(() => {
    throw new Error("boom");
  });
  session.onBeforeSettle(() => "second listener");
  const handler = [...(pi.handlers.get("agent_before_settle") ?? [])][0] as (
    event: unknown,
    ctx: ExtensionContext,
  ) => { continue?: boolean } | undefined;
  assert.equal(
    handler({ entries: [], outcome: "completed" }, ctx)?.continue,
    true,
    "the next listener still answers",
  );
  session.dispose();
  assert.equal(pi.count(), 0);
});

test("child session: only a completed run is nudged; an errored or aborted one settles", () => {
  const { pi, ctx, session } = setup();
  let asked = 0;
  session.onBeforeSettle(() => {
    asked += 1;
    return "wait";
  });
  const handler = [...(pi.handlers.get("agent_before_settle") ?? [])][0] as (
    event: unknown,
    ctx: ExtensionContext,
  ) => unknown;
  for (const outcome of ["error", "aborted", undefined])
    assert.equal(handler({ entries: [], outcome }, ctx), undefined, String(outcome));
  assert.equal(asked, 0, "the listener is not even asked");
  assert.ok(handler({ entries: [], outcome: "completed" }, ctx), "negative control: completed");
});

test("child session: an injected message wakes pi-bg; a throwing bus never fails the injection", () => {
  const woke: unknown[] = [];
  const pi = new FakePi();
  const host = Object.assign(pi, {
    events: { emit: (c: string, d: unknown) => woke.push([c, d]) },
  });
  const session = new PiChildSession(host as unknown as PiChildHost);
  const state: CtxState = { idle: true, aborts: 0, usage: undefined };
  pi.emit("session_start", {}, fakeCtx(state));
  session.sendUserMessage("steer text", "steer");
  assert.deepEqual(woke, [["pi-bg:wake", { v: 1, source: "pelegate", reason: "inject:steer" }]]);
  session.sendHidden({ customType: "x", content: "y", details: { sessionId: "s" } });
  assert.equal(woke.length, 1, "negative control: hidden guidance does not wake");

  const throwing = new FakePi();
  const bad = new PiChildSession(
    Object.assign(throwing, {
      events: {
        emit: () => {
          throw new Error("bus down");
        },
      },
    }) as unknown as PiChildHost,
  );
  throwing.emit("session_start", {}, fakeCtx(state));
  bad.sendUserMessage("still delivered", "prompt");
  assert.equal(throwing.sent.length, 1);
});

test("child session: a switch or fork at the child's terminal is cancelled with a notice", () => {
  const { pi, state } = setup();
  const notices: { text: string; level: unknown }[] = [];
  const ctx = fakeCtx(state, {
    ui: { notify: (text: string, level?: unknown) => void notices.push({ text, level }) },
  });
  const events: [string, unknown][] = [
    ["session_before_switch", { type: "session_before_switch", reason: "new" }],
    [
      "session_before_switch",
      { type: "session_before_switch", reason: "resume", targetSessionFile: "/s/other.jsonl" },
    ],
    ["session_before_fork", { type: "session_before_fork", entryId: "e1", position: "at" }],
  ];
  for (const [name, event] of events)
    assert.deepEqual(emitResult(pi, name, event, ctx), { cancel: true }, name);
  assert.equal(notices.length, 3);
  for (const { text, level } of notices) {
    assert.equal(level, "warning");
    assert.match(text, /bound to the session the owner started/, "names the cause");
    assert.match(text, /ask the owner to stop this agent/i, "names the action");
  }
  assert.equal(
    state.aborts,
    0,
    "negative control: cancelling a switch does not abort the running turn",
  );
});

test("child session: a failing notice does not stop the cancel, and dispose detaches both handlers", () => {
  const { pi, state, session } = setup();
  const ctx = fakeCtx(state, {
    ui: {
      notify: () => {
        throw new Error("stale ctx");
      },
    },
  });
  assert.deepEqual(
    emitResult(pi, "session_before_switch", { type: "session_before_switch", reason: "new" }, ctx),
    { cancel: true },
  );
  session.dispose();
  assert.equal(
    emitResult(pi, "session_before_switch", { type: "session_before_switch", reason: "new" }, ctx),
    undefined,
    "negative control: after dispose the session is no longer protected",
  );
  assert.equal(
    emitResult(
      pi,
      "session_before_fork",
      { type: "session_before_fork", entryId: "e1", position: "at" },
      ctx,
    ),
    undefined,
  );
});

// ---- launch turn (#367) ----------------------------------------------------------------------

const MARKER = "[launch marker]";

/** The runtime's side of the launch turn, recording what the adapter called. */
class Turn {
  calls: string[] = [];
  readonly answer: () => Promise<string | undefined>;
  constructor(answer: () => Promise<string | undefined> = async () => "the request") {
    this.answer = answer;
  }
  take = (): Promise<string | undefined> => {
    this.calls.push("take");
    return this.answer();
  };
  decline = (): void => {
    this.calls.push("decline");
  };
  started = (): void => {
    this.calls.push("started");
  };
}

const launchSetup = (reason = "startup") => {
  const pi = new FakePi();
  const state: CtxState = { idle: true, aborts: 0, usage: undefined };
  const ctx = fakeCtx(state);
  const session = new PiChildSession(pi as unknown as PiChildHost, { launchMarker: MARKER });
  pi.emit("session_start", { reason }, ctx);
  const input = (text: string, source = "interactive"): Promise<unknown> => {
    const handlers = [...(pi.handlers.get("input") ?? [])];
    assert.equal(handlers.length, 1, "one input handler");
    return Promise.resolve(
      (handlers[0] as (e: unknown, c: ExtensionContext) => unknown)(
        { type: "input", text, source },
        ctx,
      ),
    );
  };
  /** A run starting in pi: `before_agent_start` (with its trigger), then `agent_start`. */
  const run = (
    trigger: Record<string, unknown> = { messageType: "user", prompt: "the request" },
  ) => {
    pi.emit("before_agent_start", { type: "before_agent_start", ...trigger }, ctx);
    pi.emit("agent_start", {}, ctx);
  };
  return { pi, state, ctx, session, input, run };
};

test("child session #367: the launch marker becomes the runtime's first record", async () => {
  const { session, input, pi, run } = launchSetup();
  const turn = new Turn();
  assert.equal(session.onLaunchTurn(turn), true);
  assert.equal(session.onLaunchTurn(new Turn()), false, "one runtime");
  assert.deepEqual(await input(MARKER), { action: "transform", text: "the request" });
  assert.deepEqual(turn.calls, ["take"]);
  assert.deepEqual(pi.sent, [], "nothing went through sendUserMessage");
  run();
  assert.deepEqual(turn.calls, ["take", "started"], "the run of the request is the launch turn's");
  run();
  assert.deepEqual(turn.calls, ["take", "started"], "reported once");
  // A marker typed later is ordinary input, and the runtime is not asked again.
  assert.deepEqual(await input(MARKER), { action: "continue" });
  assert.deepEqual(turn.calls, ["take", "started"]);
});

test("child session #367: text before the marker (pi's @file arguments) is kept in front", async () => {
  const { session, input } = launchSetup();
  session.onLaunchTurn(new Turn());
  assert.deepEqual(await input(`<file>\n${MARKER}`), {
    action: "transform",
    text: "<file>\nthe request",
  });
});

test("child session #367: with nothing to deliver the marker is handled, so no turn starts", async () => {
  for (const answer of [
    async () => undefined,
    async () => {
      throw new Error("runtime broke");
    },
  ]) {
    const { session, input } = launchSetup();
    session.onLaunchTurn(new Turn(answer));
    assert.deepEqual(await input(MARKER), { action: "handled" });
  }
  const none = launchSetup();
  assert.deepEqual(await none.input(MARKER), { action: "handled" }, "no runtime registered");
  const { session, input } = launchSetup();
  session.onLaunchTurn(new Turn(async () => undefined));
  assert.deepEqual(await input(`<file>\n${MARKER}`), { action: "transform", text: "<file>\n" });
});

test("child session #367: pi busy at the marker declines the turn, and the marker is still answered", async () => {
  const { session, input, state } = launchSetup();
  const turn = new Turn();
  session.onLaunchTurn(turn);
  state.idle = false;
  assert.deepEqual(await input(MARKER), { action: "handled" });
  assert.deepEqual(turn.calls, ["decline"], "the runtime is not asked for text");
  const prefixed = launchSetup();
  const other = new Turn();
  prefixed.session.onLaunchTurn(other);
  prefixed.state.idle = false;
  assert.deepEqual(await prefixed.input(`<file>\n${MARKER}`), {
    action: "transform",
    text: "<file>\n",
  });
  assert.deepEqual(other.calls, ["decline"]);
});

test("child session #367: a run that starts before the marker declines the turn", async () => {
  const { session, input, pi, ctx } = launchSetup();
  const turn = new Turn();
  session.onLaunchTurn(turn);
  pi.emit("agent_start", {}, ctx);
  assert.deepEqual(turn.calls, ["decline"]);
  assert.deepEqual(await input(MARKER), { action: "handled" });
  assert.deepEqual(turn.calls, ["decline"]);
  // Once declined, nothing is registered any more; a run before registration declines too.
  const early = launchSetup();
  early.pi.emit("agent_start", {}, early.ctx);
  assert.equal(early.session.onLaunchTurn(new Turn()), false);
});

test("child session #367: a run that starts while the runtime answers hands the text back", async () => {
  // child-root starts the runtime unawaited, so take() can resolve after another run began.
  for (const [marker, answer] of [
    [MARKER, { action: "handled" }],
    [`<file>\n${MARKER}`, { action: "transform", text: "<file>\n" }],
  ] as const) {
    const { session, input, state, pi, ctx, run } = launchSetup();
    let resolve!: (text: string | undefined) => void;
    const turn = new Turn(() => new Promise((r) => (resolve = r)));
    session.onLaunchTurn(turn);
    const result = input(marker);
    state.idle = false;
    pi.emit("agent_start", {}, ctx);
    resolve("the request");
    assert.deepEqual(await result, answer);
    assert.deepEqual(turn.calls, ["take", "decline"]);
    state.idle = true;
    run();
    assert.deepEqual(
      turn.calls,
      ["take", "decline"],
      "nothing is reported for the handed-back text",
    );
  }
  // A run that started and ended while the runtime answered leaves pi idle: the turn goes ahead.
  const { session, input, state } = launchSetup();
  let resolve!: (text: string | undefined) => void;
  const turn = new Turn(() => new Promise((r) => (resolve = r)));
  session.onLaunchTurn(turn);
  const result = input(MARKER);
  state.idle = false;
  state.idle = true;
  resolve("the request");
  assert.deepEqual(await result, { action: "transform", text: "the request" });
  assert.deepEqual(turn.calls, ["take"]);
});

test("child session #367: a run another extension starts after the take is not the launch turn's", async () => {
  // pi may still run its initial message after that run, so the turn is not declined either: the
  // runtime resends the record if its run never starts.
  for (const trigger of [
    { messageType: "user", prompt: "another extension's prompt" },
    { messageType: "custom", message: { role: "custom", customType: "x", content: "the request" } },
  ]) {
    const { session, input, pi, ctx, run } = launchSetup();
    const turn = new Turn();
    session.onLaunchTurn(turn);
    assert.deepEqual(await input(MARKER), { action: "transform", text: "the request" });
    run(trigger);
    pi.emit("agent_start", {}, ctx); // and one without before_agent_start
    assert.deepEqual(turn.calls, ["take"], JSON.stringify(trigger));
    run();
    assert.deepEqual(turn.calls, ["take", "started"], "the launch turn's own run follows");
  }
});

test("child session #367: a launch preparation that fails does not acknowledge the next run", async () => {
  for (const trigger of [
    { messageType: "user", prompt: "another extension's prompt" },
    { messageType: "custom", message: { role: "custom", customType: "x", content: "the request" } },
  ]) {
    const { session, input, pi, ctx, run } = launchSetup();
    const turn = new Turn();
    session.onLaunchTurn(turn);
    await input(MARKER);
    // pi can fail to prepare a run after this event, without emitting agent_start.
    pi.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        messageType: "user",
        prompt: "the request",
      },
      ctx,
    );
    run(trigger);
    assert.deepEqual(turn.calls, ["take"], "the failed preparation never reached the agent");
    run();
    assert.deepEqual(turn.calls, ["take", "started"], "the retried request is acknowledged");
  }
});

test("child session #367: the launch turn's prompt may carry more than the runtime's text", async () => {
  // pi's @file text in front, or another extension's input handler that extends it.
  const { session, input, run } = launchSetup();
  const turn = new Turn();
  session.onLaunchTurn(turn);
  await input(`<file>\n${MARKER}`);
  run({ messageType: "user", prompt: "<file>\nthe request\n\n(context)" });
  assert.deepEqual(turn.calls, ["take", "started"]);
});

test("child session #367: other input continues untouched, and is not taken for the marker", async () => {
  const { session, input } = launchSetup();
  const turn = new Turn();
  session.onLaunchTurn(turn);
  assert.deepEqual(await input("hello"), { action: "continue" });
  assert.deepEqual(await input(MARKER, "extension"), { action: "continue" });
  assert.deepEqual(turn.calls, []);
  assert.deepEqual(await input(MARKER), { action: "transform", text: "the request" });
});

test("child session #367: no launch turn after a reload or without a marker", async () => {
  const reload = launchSetup("reload");
  assert.equal(reload.session.onLaunchTurn(new Turn()), false);
  assert.deepEqual(await reload.input(MARKER), { action: "continue" });

  const pi = new FakePi();
  const plain = new PiChildSession(pi as unknown as PiChildHost);
  pi.emit(
    "session_start",
    { reason: "startup" },
    fakeCtx({ idle: true, aborts: 0, usage: undefined }),
  );
  assert.equal(plain.onLaunchTurn(new Turn()), false);
  assert.equal(pi.handlers.get("input")?.size ?? 0, 0, "no input handler without a marker");
});

test("child session #367: a disposed adapter still answers the marker, without asking the runtime", async () => {
  const { session, input } = launchSetup();
  const turn = new Turn();
  session.onLaunchTurn(turn);
  session.dispose();
  assert.deepEqual(await input(MARKER), { action: "handled" });
  assert.deepEqual(turn.calls, ["decline"]);
});

test("child session #367: a copy that yields lets the marker through to the active one", async () => {
  const { session, pi } = launchSetup();
  session.onLaunchTurn(new Turn());
  session.dispose({ yieldLaunch: true });
  assert.equal(pi.handlers.get("input")?.size ?? 0, 0);
  assert.equal(pi.count(), 0, "every subscription is gone");
});

test("child session #367: text the runtime gave is delivered even if the adapter was disposed meanwhile", async () => {
  const { session, input } = launchSetup();
  let answer!: (text: string | undefined) => void;
  session.onLaunchTurn(new Turn(() => new Promise((resolve) => (answer = resolve))));
  const result = input(MARKER);
  session.dispose();
  answer("the request");
  assert.deepEqual(await result, { action: "transform", text: "the request" });
});

test("child session #367: until the launch turn starts, injections queue behind it with deliverAs", async () => {
  const { session, input, pi, ctx, run } = launchSetup();
  session.onLaunchTurn(new Turn());
  await input(MARKER);
  session.sendUserMessage("early steer", "steer");
  session.sendUserMessage("early prompt", "prompt");
  run();
  pi.emit("agent_settled", { aborted: false }, ctx);
  session.sendUserMessage("idle prompt", "prompt");
  assert.deepEqual(pi.sent, [
    { text: "early steer", options: { deliverAs: "steer" } },
    { text: "early prompt", options: { deliverAs: "followUp" } },
    { text: "idle prompt", options: { deliverAs: "followUp" } },
  ]);
});
