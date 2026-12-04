import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SettledInfo } from "../ports/runtime.ts";
import { PiChildSession, type PiChildHost } from "./pi-child-session.ts";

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

test("child session: injection uses deliverAs only while streaming", () => {
  const { pi, ctx, session, state } = setup();
  pi.emit("session_start", {}, ctx);
  session.sendUserMessage("idle prompt", "prompt");
  state.idle = false;
  session.sendUserMessage("busy prompt", "prompt");
  session.sendUserMessage("busy steer", "steer");
  state.idle = true;
  session.sendUserMessage("idle steer", "steer");
  assert.deepEqual(pi.sent, [
    { text: "idle prompt", options: undefined },
    { text: "busy prompt", options: { deliverAs: "followUp" } },
    { text: "busy steer", options: { deliverAs: "steer" } },
    { text: "idle steer", options: undefined },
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

test("child session: compaction is reported except manual, and listeners unsubscribe", () => {
  const { pi, ctx, session } = setup();
  const reasons: string[] = [];
  const off = session.onCompaction((r) => reasons.push(r));
  pi.emit("session_before_compact", { reason: "manual" }, ctx);
  pi.emit("session_before_compact", { reason: "threshold" }, ctx);
  pi.emit("session_before_compact", { reason: "overflow" }, ctx);
  off();
  pi.emit("session_before_compact", { reason: "overflow" }, ctx);
  assert.deepEqual(reasons, ["threshold", "overflow"]);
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
