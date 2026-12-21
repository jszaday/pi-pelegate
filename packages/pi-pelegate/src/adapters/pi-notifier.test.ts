import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@jszaday/pelegate/testing/fake-clock";
import { CapturingLogger } from "@jszaday/pelegate/testing/service-harness";
import { settingsWith } from "@jszaday/pelegate/testing/store-fixtures";
import type { OwnerNotice } from "@jszaday/pelegate/ports/runtime";
import { PiNotifier, type PiNotifierHost } from "./pi-notifier.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => void;

interface Sent {
  message: {
    customType: string;
    content: unknown;
    display: boolean;
    details?: unknown;
  };
  options: { triggerTurn?: boolean; deliverAs?: string } | undefined;
}

/** A fake pi: records sendMessage, keeps event handlers, and can reject a message. */
class FakePi {
  readonly sent: Sent[] = [];
  readonly handlers = new Map<string, Set<Handler>>();
  rejectWith?: Error;
  asyncReject?: Error;
  /**
   * An idle waking send (no deliverAs) starts a run with the message, so pi emits its message_end
   * inside sendMessage (pi emits agent_start and then message_end a moment later; the notifier
   * does not depend on the order). Off: pi accepts the call but the run never starts (#157).
   */
  startsIdleRuns = true;

  sendMessage = (message: Sent["message"], options?: Sent["options"]): unknown => {
    if (this.rejectWith) throw this.rejectWith;
    const sent = { message, options };
    this.sent.push(sent);
    if (this.asyncReject) return Promise.reject(this.asyncReject);
    if (this.startsIdleRuns && options?.triggerTurn !== false && options?.deliverAs === undefined)
      this.messageEnd(sent, undefined as unknown as ExtensionContext);
    return undefined;
  };

  on = (event: string, handler: Handler): (() => void) => {
    const set = this.handlers.get(event) ?? new Set();
    this.handlers.set(event, set);
    set.add(handler);
    return () => set.delete(handler);
  };

  emit(event: string, ctx: ExtensionContext): void {
    for (const handler of this.handlers.get(event) ?? []) handler({ type: event }, ctx);
  }

  /** pi's message_end; pi passes a new message object that keeps the sent `details`. */
  messageEnd(sent: Sent, ctx: ExtensionContext): void {
    const message = { role: "custom", ...sent.message };
    for (const handler of this.handlers.get("message_end") ?? [])
      handler({ type: "message_end", message }, ctx);
  }

  get listenerCount(): number {
    return [...this.handlers.values()].reduce((n, set) => n + set.size, 0);
  }
}

class FakeContext {
  idle = true;
  readonly notes: { text: string; level: string }[] = [];
  throwOnUse = false;
  ui = {
    notify: (text: string, level?: string) => {
      if (this.throwOnUse) throw new Error("This extension ctx is stale");
      this.notes.push({ text, level: level ?? "info" });
    },
  };
  isIdle = (): boolean => {
    if (this.throwOnUse) throw new Error("This extension ctx is stale");
    return this.idle;
  };
  asContext(): ExtensionContext {
    return this as unknown as ExtensionContext;
  }
}

function build(t: { after(fn: () => unknown): void }) {
  const pi = new FakePi();
  const clock = new FakeClock(0);
  const logger = new CapturingLogger();
  const settings = settingsWith();
  const notifier = new PiNotifier({
    pi: pi as unknown as PiNotifierHost,
    clock,
    logger,
    settings: () => settings,
  });
  const detach = notifier.attach();
  t.after(detach);
  const ctx = new FakeContext();
  return { pi, clock, logger, notifier, ctx, settings };
}

const notice = (patch: Partial<OwnerNotice> = {}): OwnerNotice => ({
  kind: "result",
  content: "<pelegate>done</pelegate>",
  from: "worker",
  details: { ref: "result:worker#1" },
  ...patch,
});

test("an idle owner is woken: customType pelegate-<kind>, triggerTurn true, no deliverAs (FM-32)", (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  notifier.deliver(notice());
  assert.equal(pi.sent.length, 1);
  const { message, options } = pi.sent[0]!;
  assert.equal(message.customType, "pelegate-result");
  assert.equal(message.content, "<pelegate>done</pelegate>");
  assert.equal(message.display, true);
  assert.deepEqual(message.details, { ref: "result:worker#1", from: "worker" });
  assert.deepEqual(options, { triggerTurn: true });
});

test("a streaming owner always gets deliverAs (F3); wake false never triggers a turn", (t) => {
  const { pi, notifier, ctx } = build(t);
  ctx.idle = false;
  pi.emit("agent_start", ctx.asContext());
  notifier.deliver(notice());
  notifier.deliver(notice({ kind: "ownerMessage", wake: false }));
  assert.deepEqual(pi.sent[0]!.options, { triggerTurn: true, deliverAs: "steer" });
  assert.equal(pi.sent[1]!.message.customType, "pelegate-ownerMessage");
  assert.deepEqual(pi.sent[1]!.options, { triggerTurn: false, deliverAs: "followUp" });
  // Negative control: the same notice to an idle owner carries no deliverAs.
  ctx.idle = true;
  pi.emit("agent_end", ctx.asContext());
  notifier.deliver(notice());
  assert.deepEqual(pi.sent[2]!.options, { triggerTurn: true });
});

test("before any context was captured the adapter assumes streaming, which is safe when idle", (t) => {
  const { pi, notifier } = build(t);
  notifier.deliver(notice());
  assert.deepEqual(pi.sent[0]!.options, { triggerTurn: true, deliverAs: "steer" });
});

test("the newest context wins, and a stale one is dropped instead of crashing delivery", (t) => {
  const { pi, notifier, ctx } = build(t);
  const first = new FakeContext();
  first.idle = false;
  pi.emit("session_start", first.asContext());
  pi.emit("turn_end", ctx.asContext());
  notifier.deliver(notice());
  assert.deepEqual(pi.sent[0]!.options, { triggerTurn: true }, "the later (idle) context is used");
  ctx.throwOnUse = true;
  notifier.deliver(notice());
  assert.deepEqual(pi.sent[1]!.options, { triggerTurn: true, deliverAs: "steer" });
});

test("FM-35: notices are held while a dialog is open and sent in order when it closes", (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.emit("ui_prompt_start", ctx.asContext());
  notifier.deliver(notice({ content: "one" }));
  notifier.deliver(notice({ content: "two", kind: "ask" }));
  assert.equal(pi.sent.length, 0, "nothing is injected into a pending question");
  pi.emit("ui_prompt_start", ctx.asContext());
  pi.emit("ui_prompt_end", ctx.asContext());
  assert.equal(pi.sent.length, 0, "still one dialog open");
  pi.emit("ui_prompt_end", ctx.asContext());
  assert.deepEqual(
    pi.sent.map((s) => s.message.content),
    ["one", "two"],
  );
  notifier.deliver(notice({ content: "three" }));
  assert.equal(pi.sent.length, 3, "delivery is direct again");
});

test("FM-35: a lost dialog-closed event does not hold notices forever", (t) => {
  const { pi, notifier, ctx, clock, settings } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.emit("ui_prompt_start", ctx.asContext());
  notifier.deliver(notice({ content: "held" }));
  clock.advance(settings.mailbox.dialogDeferMaxMs - 1);
  assert.equal(pi.sent.length, 0);
  clock.advance(1);
  assert.deepEqual(
    pi.sent.map((s) => s.message.content),
    ["held"],
  );
  assert.equal(clock.pending, 0);
});

test("#385: while pi is busy without a run notices are held in order; pi idle at a recheck releases them", (t) => {
  const { pi, notifier, ctx, clock, settings } = build(t);
  pi.emit("session_start", ctx.asContext());
  ctx.idle = false;
  notifier.deliver(notice({ content: "one" }));
  notifier.deliver(notice({ content: "two", wake: false }));
  clock.advance(settings.mailbox.dialogDeferMaxMs * 2);
  assert.equal(pi.sent.length, 0, "a long compaction is waited out, whatever the dialog limit is");
  ctx.idle = true;
  clock.advance(settings.mailbox.busyRecheckMs);
  assert.deepEqual(
    pi.sent.map((s) => s.message.content),
    ["one", "two"],
  );
  assert.equal(clock.pending, 0);
});

test("#385: a run that starts releases held notices into it at once", (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  ctx.idle = false;
  notifier.deliver(notice());
  assert.equal(pi.sent.length, 0);
  pi.emit("agent_start", ctx.asContext());
  assert.deepEqual(pi.sent[0]!.options, { triggerTurn: true, deliverAs: "steer" });
  // The run is over: busy without a run holds again.
  pi.emit("agent_settled", ctx.asContext());
  notifier.deliver(notice());
  assert.equal(pi.sent.length, 1);
});

test("#385: a dialog and a compaction that overlap hold until both are over", (t) => {
  const { pi, notifier, ctx, clock, settings } = build(t);
  pi.emit("session_start", ctx.asContext());
  ctx.idle = false;
  notifier.deliver(notice());
  pi.emit("ui_prompt_start", ctx.asContext());
  ctx.idle = true;
  clock.advance(settings.mailbox.busyRecheckMs);
  assert.equal(pi.sent.length, 0, "the dialog is still open");
  ctx.idle = false;
  pi.emit("ui_prompt_end", ctx.asContext());
  assert.equal(pi.sent.length, 0, "pi is still compacting");
  ctx.idle = true;
  clock.advance(settings.mailbox.busyRecheckMs);
  assert.equal(pi.sent.length, 1);
});

test("#385: the limit of a dialog that closed during a compaction does not cut a later dialog short", (t) => {
  const { pi, notifier, ctx, clock, settings } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.emit("ui_prompt_start", ctx.asContext());
  notifier.deliver(notice());
  ctx.idle = false;
  pi.emit("ui_prompt_end", ctx.asContext());
  clock.advance(settings.mailbox.dialogDeferMaxMs - 1);
  pi.emit("ui_prompt_start", ctx.asContext());
  ctx.idle = true;
  clock.advance(settings.mailbox.busyRecheckMs);
  assert.equal(pi.sent.length, 0, "the second dialog has only just opened");
  pi.emit("ui_prompt_end", ctx.asContext());
  assert.equal(pi.sent.length, 1);
});

test("#385: a released notice that starts a run holds the rest until the run has begun", (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.emit("ui_prompt_start", ctx.asContext());
  for (const content of ["one", "two", "three"]) notifier.deliver(notice({ content }));
  const send = pi.sendMessage;
  pi.sendMessage = (message, options) => {
    ctx.idle = false; // pi is preparing the run
    return send(message, options);
  };
  pi.emit("ui_prompt_end", ctx.asContext());
  assert.equal(pi.sent.length, 1);
  pi.emit("agent_start", ctx.asContext());
  assert.deepEqual(
    pi.sent.map((s) => s.message.content),
    ["one", "two", "three"],
  );
});

test("#385: attached while a run streams, the next turn_start shows the run", (t) => {
  const { pi, notifier, ctx } = build(t);
  ctx.idle = false;
  pi.emit("turn_start", ctx.asContext());
  notifier.deliver(notice());
  assert.equal(pi.sent.length, 1);
});

test("alerts go to ctx.ui.notify even while a dialog is open; without a context they are logged", (t) => {
  const { pi, notifier, ctx, logger } = build(t);
  notifier.alert("before any event", "warning");
  assert.equal(logger.at("warn").length, 1);
  pi.emit("session_start", ctx.asContext());
  pi.emit("ui_prompt_start", ctx.asContext());
  notifier.alert("hc is down", "error");
  assert.deepEqual(ctx.notes, [{ text: "hc is down", level: "error" }]);
  ctx.throwOnUse = true;
  notifier.alert("second", "info");
  assert.equal(logger.at("info").length >= 1, true, "a stale context falls back to the log");
});

test("a synchronous pi rejection reaches the caller; an asynchronous one is logged, not unhandled", async (t) => {
  const { pi, notifier, ctx, logger } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.rejectWith = new Error("pi rejected the message");
  assert.throws(() => notifier.deliver(notice()), /pi rejected the message/);
  pi.rejectWith = undefined;
  pi.asyncReject = new Error("late rejection");
  notifier.deliver(notice());
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(logger.at("error").some((l) => /late rejection/.test(String(l.fields?.error))));
});

test("a held notice that pi rejects on release is alerted, and the rest still go out", (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.emit("ui_prompt_start", ctx.asContext());
  notifier.deliver(notice({ content: "a" }));
  notifier.deliver(notice({ content: "b" }));
  const original = pi.sendMessage;
  let calls = 0;
  pi.sendMessage = (message, options) => {
    if (calls++ === 0) throw new Error("rejected");
    return original(message, options);
  };
  pi.emit("ui_prompt_end", ctx.asContext());
  assert.deepEqual(
    pi.sent.map((s) => s.message.content),
    ["b"],
  );
  assert.equal(ctx.notes.length, 1);
  assert.match(ctx.notes[0]!.text, /could not deliver a held result notice/);
});

test("pi's session_shutdown does not dispose the notifier: coalescer stop, then dispose, delivers buffered notices", async (t) => {
  const { pi, notifier, ctx, clock, logger, settings } = build(t);
  const { CoalescingNotifier } = await import("@jszaday/pelegate/services/owner-notices");
  const coalescer = new CoalescingNotifier({
    inner: notifier,
    clock,
    logger,
    settings: () => settings,
  });
  pi.emit("session_start", ctx.asContext());
  coalescer.deliver(notice({ content: "buffered" }));
  pi.emit("session_shutdown", ctx.asContext());
  assert.ok(pi.listenerCount > 0, "the adapter stays attached until the root disposes it");
  await coalescer.stop();
  assert.deepEqual(
    pi.sent.map((s) => s.message.content),
    ["buffered"],
  );
  notifier.dispose();
  assert.equal(pi.listenerCount, 0, "R1: /reload leaves no stale handler behind");
  assert.throws(() => notifier.deliver(notice()), /shut down with the session/);
  notifier.dispose();
});

test("dispose flushes notices held for a dialog", (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.emit("ui_prompt_start", ctx.asContext());
  notifier.deliver(notice({ content: "held at shutdown" }));
  notifier.dispose();
  assert.deepEqual(
    pi.sent.map((s) => s.message.content),
    ["held at shutdown"],
  );
});

test("receipt: fires once pi accepted a direct notice, and not when pi rejects it", (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  let receipts = 0;
  notifier.deliver(notice(), () => receipts++);
  assert.equal(receipts, 1);
  pi.rejectWith = new Error("pi rejected the message");
  assert.throws(() => notifier.deliver(notice(), () => receipts++), /pi rejected the message/);
  assert.equal(receipts, 1, "a rejected notice gets no receipt");
  pi.rejectWith = undefined;
  notifier.deliver(notice());
  assert.equal(pi.sent.length, 2, "a caller that passes no receipt is unaffected");
});

test("receipt: an asynchronous pi acceptance fires it late, an asynchronous rejection fails exactly once instead", async (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  let receipts = 0;
  const failures: unknown[] = [];
  pi.asyncReject = new Error("late rejection");
  notifier.deliver(
    notice(),
    () => receipts++,
    (error) => failures.push(error),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(receipts, 0);
  assert.deepEqual(failures, [pi.asyncReject], "onFailed gets pi's error, once");
  let accept = (): void => undefined;
  pi.sendMessage = () => new Promise<void>((resolve) => (accept = resolve));
  notifier.deliver(notice({ wake: false }), () => receipts++);
  assert.equal(receipts, 0, "pi has not accepted it yet");
  accept();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(receipts, 1);
  assert.equal(failures.length, 1, "an accepted notice never reports a failure");
});

test("receipt: a held notice gets its receipt only after the dialog closed and pi has it", (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.emit("ui_prompt_start", ctx.asContext());
  const order: string[] = [];
  notifier.deliver(notice({ content: "one" }), () => order.push("one"));
  notifier.deliver(notice({ content: "two" }), () => order.push("two"));
  assert.deepEqual(order, [], "held: pi does not have it, so no receipt (negative control)");
  pi.emit("ui_prompt_end", ctx.asContext());
  assert.deepEqual(order, ["one", "two"]);
  assert.equal(pi.sent.length, 2);
});

test("receipt: a held notice that pi rejects on release fails instead; the next one still gets its receipt", (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.emit("ui_prompt_start", ctx.asContext());
  const order: string[] = [];
  notifier.deliver(
    notice({ content: "a" }),
    () => order.push("a"),
    (error) => order.push(`failed a: ${(error as Error).message}`),
  );
  notifier.deliver(
    notice({ content: "b" }),
    () => order.push("b"),
    () => order.push("failed b"),
  );
  const original = pi.sendMessage;
  let calls = 0;
  pi.sendMessage = (message, options) => {
    if (calls++ === 0) throw new Error("rejected");
    return original(message, options);
  };
  pi.emit("ui_prompt_end", ctx.asContext());
  assert.deepEqual(order, ["failed a: rejected", "b"]);
});

test("receipt: a held notice that pi rejects asynchronously on release fails once; dispose reports no failure", async (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.emit("ui_prompt_start", ctx.asContext());
  const order: string[] = [];
  notifier.deliver(
    notice(),
    () => order.push("receipt"),
    (error) => order.push(`failed ${(error as Error).message}`),
  );
  pi.asyncReject = new Error("late on release");
  pi.emit("ui_prompt_end", ctx.asContext());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["failed late on release"]);

  pi.emit("ui_prompt_start", ctx.asContext());
  notifier.deliver(
    notice(),
    () => order.push("receipt"),
    () => order.push("failed at shutdown"),
  );
  notifier.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["failed late on release"], "shutdown gives neither (negative control)");
});

test("receipt: a failure handler that throws is logged and does not escape", async (t) => {
  const { pi, notifier, ctx, logger } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.asyncReject = new Error("late");
  notifier.deliver(notice(), undefined, () => {
    throw new Error("handler broke");
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    logger.at("error").some((l) => /failure handler threw/.test(l.message)),
    true,
  );
});

test("receipt: dispose with notices held sends them but gives no receipt, so their records are redelivered", (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.emit("ui_prompt_start", ctx.asContext());
  let receipts = 0;
  notifier.deliver(notice({ content: "held at shutdown" }), () => receipts++);
  notifier.dispose();
  assert.equal(pi.sent.length, 1, "best effort: pi may keep it");
  assert.equal(receipts, 0, "pi is shutting down: not trusted as acceptance");
});

test("receipt: a receipt handler that throws is logged and does not fail the delivery", (t) => {
  const { pi, notifier, ctx, logger } = build(t);
  pi.emit("session_start", ctx.asContext());
  notifier.deliver(notice(), () => {
    throw new Error("mark failed");
  });
  assert.ok(logger.at("error").some((l) => /mark failed/.test(String(l.fields?.error))));
});

test("a delivered notice wakes pi-bg after pi accepted it; a throwing bus does not fail it", (t) => {
  const woke: unknown[] = [];
  const pi = new FakePi();
  const withBus = (emit: (c: string, d: unknown) => void) =>
    Object.assign(pi, { events: { emit } }) as unknown as PiNotifierHost;
  const make = (emit: (c: string, d: unknown) => void) => {
    const settings = settingsWith();
    const n = new PiNotifier({
      pi: withBus(emit),
      clock: new FakeClock(0),
      logger: new CapturingLogger(),
      settings: () => settings,
    });
    t.after(n.attach());
    return n;
  };
  const ctx = new FakeContext();
  const notifier = make((c, d) => woke.push([c, d, pi.sent.length]));
  pi.emit("session_start", ctx.asContext());
  notifier.deliver(notice());
  assert.deepEqual(woke, [
    ["pi-bg:wake", { v: 1, source: "pelegate", reason: "notice:result" }, 1],
  ]);

  let delivered = 0;
  const bad = make(() => {
    throw new Error("bus down");
  });
  pi.emit("session_start", ctx.asContext());
  bad.deliver(notice(), () => (delivered += 1));
  assert.equal(delivered, 1, "negative control: a bus failure still counts as delivered");
});

test("receipt: a waking notice queued while streaming waits for its message_end (FM-01)", (t) => {
  const { pi, notifier, ctx } = build(t);
  ctx.idle = false;
  pi.emit("agent_start", ctx.asContext());
  let receipts = 0;
  const failures: unknown[] = [];
  notifier.deliver(
    notice(),
    () => receipts++,
    (error) => failures.push(error),
  );
  notifier.deliver(notice({ details: { ref: "result:worker#2" } }), () => receipts++);
  assert.equal(receipts, 0, "queued in pi's memory only: no receipt yet");
  pi.messageEnd(pi.sent[1]!, ctx.asContext());
  assert.equal(receipts, 1, "the second notice entered the session");
  pi.messageEnd(
    {
      ...pi.sent[0]!,
      message: { ...pi.sent[0]!.message, details: { ref: "result:worker#1", from: "worker" } },
    },
    ctx.asContext(),
  );
  assert.equal(
    receipts,
    1,
    "negative control: equal details in another object are another message",
  );
  pi.messageEnd(pi.sent[0]!, ctx.asContext());
  pi.messageEnd(pi.sent[0]!, ctx.asContext());
  assert.equal(receipts, 2, "one receipt per notice, however often message_end repeats");
  ctx.idle = true;
  pi.emit("agent_settled", ctx.asContext());
  assert.deepEqual(failures, [], "a confirmed notice is not failed at agent_settled");
});

test("receipt: a queued notice still unconfirmed at agent_settled was dropped and fails once (FM-01)", (t) => {
  const { pi, notifier, ctx, logger } = build(t);
  ctx.idle = false;
  pi.emit("agent_start", ctx.asContext());
  let receipts = 0;
  const failures: unknown[] = [];
  notifier.deliver(
    notice(),
    () => receipts++,
    (error) => failures.push(error),
  );
  ctx.idle = true;
  pi.emit("agent_settled", ctx.asContext());
  pi.emit("agent_settled", ctx.asContext());
  assert.equal(failures.length, 1);
  assert.match(String(failures[0]), /pi dropped the queued result notice.*sends it again/);
  assert.ok(logger.at("warn").some((l) => /dropped before the model saw it/.test(l.message)));
  pi.messageEnd(pi.sent[0]!, ctx.asContext());
  assert.equal(receipts, 0, "a late message_end after the failure gives no second outcome");
});

test("receipt: a non-waking send is not queued by pi, so its receipt is immediate (FM-01)", (t) => {
  const { pi, notifier, ctx } = build(t);
  ctx.idle = false;
  pi.emit("agent_start", ctx.asContext());
  let receipts = 0;
  notifier.deliver(notice({ wake: false }), () => receipts++);
  assert.equal(receipts, 1, "a non-waking notice goes to the list pi always flushes");
  ctx.idle = true;
  pi.emit("agent_end", ctx.asContext());
  notifier.deliver(notice({ wake: false }), () => receipts++);
  assert.equal(receipts, 2, "pi appends a non-waking notice to an idle session at once");
});

test("receipt: an idle waking send is confirmed by message_end of the run it starts, not by sendMessage returning (#157)", (t) => {
  const { pi, notifier, ctx } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.startsIdleRuns = false;
  let receipts = 0;
  const failures: unknown[] = [];
  notifier.deliver(
    notice(),
    () => receipts++,
    (error) => failures.push(error),
  );
  assert.equal(pi.sent.length, 1);
  assert.deepEqual(pi.sent[0]!.options, { triggerTurn: true }, "an idle send, no deliverAs");
  assert.equal(receipts, 0, "pi accepted the call but no run has started: no receipt yet");
  pi.emit("agent_start", ctx.asContext());
  pi.messageEnd(pi.sent[0]!, ctx.asContext());
  assert.equal(receipts, 1, "message_end of the started run is the receipt");
  assert.deepEqual(failures, []);
});

test("receipt: an idle waking send whose run never starts fails after runStartConfirmMs, once (#157)", (t) => {
  const { pi, notifier, ctx, clock, settings, logger } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.startsIdleRuns = false;
  let receipts = 0;
  const failures: unknown[] = [];
  notifier.deliver(
    notice(),
    () => receipts++,
    (error) => failures.push(error),
  );
  clock.advance(settings.mailbox.runStartConfirmMs - 1);
  assert.deepEqual(failures, [], "not before the wait is over");
  clock.advance(1);
  assert.equal(failures.length, 1);
  assert.match(
    String(failures[0]),
    /pi did not start a run for the result notice.*sends it again.*pi's log/,
  );
  assert.ok(logger.at("warn").some((l) => /did not start a run/.test(l.message)));
  clock.advance(settings.mailbox.runStartConfirmMs);
  pi.emit("agent_settled", ctx.asContext());
  pi.messageEnd(pi.sent[0]!, ctx.asContext());
  assert.equal(receipts, 0, "a late message_end after the failure gives no second outcome");
  assert.equal(failures.length, 1, "exactly one failure");
});

test("receipt: an idle send whose run starts is not failed by the start wait (#157 negative controls)", (t) => {
  const { pi, notifier, ctx, clock, settings } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.startsIdleRuns = false;
  let receipts = 0;
  const failures: unknown[] = [];
  const fail = (error: unknown) => failures.push(error);
  // agent_start: the run began, the message follows; agent_settled backstops it from here.
  notifier.deliver(notice(), () => receipts++, fail);
  pi.emit("agent_start", ctx.asContext());
  clock.advance(settings.mailbox.runStartConfirmMs * 2);
  assert.deepEqual(failures, [], "a started run ends the start wait");
  pi.messageEnd(pi.sent[0]!, ctx.asContext());
  assert.equal(receipts, 1);
  // The session got busy with something else before the wait ended: no verdict from the timer.
  notifier.deliver(notice({ details: { ref: "result:worker#2" } }), () => receipts++, fail);
  ctx.idle = false;
  clock.advance(settings.mailbox.runStartConfirmMs);
  assert.deepEqual(
    failures,
    [],
    "a busy session leaves the verdict to message_end or agent_settled",
  );
  ctx.idle = true;
  pi.emit("agent_settled", ctx.asContext());
  assert.equal(failures.length, 1, "agent_settled fails the one still unconfirmed");
});

test("receipt: a start that is busy at the wait's end and then fails with no event still fails (#157)", (t) => {
  const { pi, notifier, ctx, clock, settings } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.startsIdleRuns = false;
  const failures: unknown[] = [];
  notifier.deliver(
    notice(),
    () => undefined,
    (error) => failures.push(error),
  );
  // pi marks the session busy as soon as it starts preparing the run (compaction, hooks).
  ctx.idle = false;
  clock.advance(settings.mailbox.runStartConfirmMs);
  assert.deepEqual(failures, [], "busy at the wait's end: no verdict yet");
  // The start fails: pi logs it, goes idle and emits no agent_settled.
  ctx.idle = true;
  clock.advance(settings.mailbox.runStartConfirmMs);
  assert.equal(failures.length, 1, "failed within one more wait, so the record is retried");
});

test("receipt: dispose cancels the start wait and gives neither outcome (#157)", (t) => {
  const { pi, notifier, ctx, clock, settings } = build(t);
  pi.emit("session_start", ctx.asContext());
  pi.startsIdleRuns = false;
  let outcomes = 0;
  notifier.deliver(
    notice(),
    () => outcomes++,
    () => outcomes++,
  );
  notifier.dispose();
  clock.advance(settings.mailbox.runStartConfirmMs * 2);
  assert.equal(outcomes, 0);
});

test("receipt: dispose with a queued notice unconfirmed gives neither outcome, so its record is redelivered (FM-01)", (t) => {
  const { pi, notifier, ctx } = build(t);
  ctx.idle = false;
  pi.emit("agent_start", ctx.asContext());
  let outcomes = 0;
  notifier.deliver(
    notice(),
    () => outcomes++,
    () => outcomes++,
  );
  notifier.dispose();
  pi.emit("agent_settled", ctx.asContext());
  pi.messageEnd(pi.sent[0]!, ctx.asContext());
  assert.equal(outcomes, 0);
});

test("receipt: a queued notice pi rejects synchronously is not left waiting (FM-01)", (t) => {
  const { pi, notifier, ctx } = build(t);
  ctx.idle = false;
  pi.emit("agent_start", ctx.asContext());
  const failures: unknown[] = [];
  pi.rejectWith = new Error("pi rejected the message");
  assert.throws(() => notifier.deliver(notice(), undefined, (e) => failures.push(e)));
  pi.emit("agent_settled", ctx.asContext());
  assert.deepEqual(failures, [], "a throw from deliver is the failure; agent_settled adds none");
});
