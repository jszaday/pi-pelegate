import assert from "node:assert/strict";
import test from "node:test";
import type { OwnerNotice } from "../ports/runtime.ts";
import { serviceWorld, type ServiceWorld } from "../../test/support/service-harness.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { CoalescingNotifier, mergeNotices } from "./owner-notices.ts";

function build(
  t: { after(fn: () => unknown): void },
  patch?: Parameters<typeof settingsWith>[0],
  openSenders?: () => ReadonlySet<string> | undefined,
) {
  const w: ServiceWorld = serviceWorld({ settings: settingsWith(patch) });
  t.after(w.cleanup);
  const notifier = new CoalescingNotifier({
    inner: w.notifier,
    clock: w.clock,
    logger: w.logger,
    settings: () => w.settings,
    ...(openSenders ? { openSenders } : {}),
  });
  t.after(() => notifier.stop());
  return { w, notifier, windowMs: w.settings.mailbox.noticeCoalesceMs };
}

const notice = (patch: Partial<OwnerNotice> = {}): OwnerNotice => ({
  kind: "result",
  content: "c",
  from: "a",
  ...patch,
});

test("notices inside the window become one message, delivered when the window closes", (t) => {
  const { w, notifier, windowMs } = build(t);
  notifier.deliver(notice({ content: "one", from: "a" }));
  notifier.deliver(notice({ content: "two", from: "b", kind: "ownerMessage", wake: false }));
  notifier.deliver(notice({ content: "three", from: "a" }));
  assert.equal(w.notifier.delivered.length, 0, "nothing before the window closes");
  w.clock.advance(windowMs - 1);
  assert.equal(w.notifier.delivered.length, 0);
  w.clock.advance(1);
  assert.equal(w.notifier.delivered.length, 1);
  const merged = w.notifier.delivered[0]!;
  assert.equal(merged.content, "one\n\ntwo\n\nthree", "arrival order, each notice's own text kept");
  assert.equal(merged.from, undefined, "several senders have no single sender");
  assert.equal(merged.details?.count, 3);
  const parts = (merged.details?.merged ?? []) as {
    kind: string;
    from?: string;
  }[];
  assert.deepEqual(
    parts.map((m) => `${m.kind}:${m.from}`),
    ["result:a", "ownerMessage:b", "result:a"],
  );
});

test("negative control: with coalescing off the same three notices arrive as three", (t) => {
  const { w, notifier } = build(t, { mailbox: { noticeCoalesceMs: 0 } });
  notifier.deliver(notice({ content: "one" }));
  notifier.deliver(notice({ content: "two" }));
  notifier.deliver(notice({ content: "three" }));
  assert.deepEqual(
    w.notifier.delivered.map((n) => n.content),
    ["one", "two", "three"],
  );
  assert.equal(w.clock.pending, 0, "no timer when disabled");
});

test("the window is fixed from the first notice, not extended by later ones", (t) => {
  const { w, notifier, windowMs } = build(t);
  notifier.deliver(notice({ content: "first" }));
  w.clock.advance(windowMs - 10);
  notifier.deliver(notice({ content: "second" }));
  w.clock.advance(10);
  assert.equal(w.notifier.delivered.length, 1);
  assert.equal(w.notifier.delivered[0]!.content, "first\n\nsecond");
  notifier.deliver(notice({ content: "third" }));
  w.clock.advance(windowMs);
  assert.equal(w.notifier.delivered.length, 2, "a later notice opens a new window");
});

test("FM-32: the merged message wakes when any notice wakes, and not when none does", (t) => {
  assert.equal(mergeNotices([notice({ wake: false }), notice({ wake: true })]).wake, true);
  assert.equal(
    mergeNotices([notice({ wake: false }), notice({ kind: "result" })]).wake,
    true,
    "absent wake means true",
  );
  assert.equal(mergeNotices([notice({ wake: false }), notice({ wake: false })]).wake, false);
  const { w, notifier, windowMs } = build(t);
  notifier.deliver(notice({ kind: "ownerMessage", wake: false }));
  notifier.deliver(notice({ kind: "result" }));
  w.clock.advance(windowMs);
  assert.equal(w.notifier.delivered[0]!.wake, true, "a result in the window wakes an idle owner");
});

test("the merged kind is the most urgent; one sender keeps its name; one notice is unchanged", () => {
  assert.equal(
    mergeNotices([
      notice({ kind: "attention" }),
      notice({ kind: "ownerMessage" }),
      notice({ kind: "ask" }),
    ]).kind,
    "ask",
  );
  assert.equal(
    mergeNotices([notice({ kind: "attention" }), notice({ kind: "result" })]).kind,
    "result",
  );
  assert.equal(mergeNotices([notice({ from: "a" }), notice({ from: "a" })]).from, "a");
  const single = notice();
  assert.equal(mergeNotices([single]), single);
});

test("alert passes straight through and does not flush the queue", (t) => {
  const { w, notifier } = build(t);
  notifier.deliver(notice());
  notifier.alert("hc went away", "warning");
  assert.deepEqual(w.notifier.alerts, [{ text: "hc went away", level: "warning" }]);
  assert.equal(w.notifier.delivered.length, 0);
});

test("stop flushes the queue and cancels the timer; later notices pass straight through until start", async (t) => {
  const { w, notifier, windowMs } = build(t);
  notifier.deliver(notice({ content: "queued" }));
  await notifier.stop();
  assert.equal(w.notifier.delivered.length, 1, "flushed on stop");
  assert.equal(w.clock.pending, 0, "R1: no timer survives stop");
  w.clock.advance(windowMs * 2);
  assert.equal(w.notifier.delivered.length, 1, "the cancelled window does not deliver twice");
  notifier.deliver(notice({ content: "late" }));
  assert.equal(w.notifier.delivered.length, 2, "after stop a notice is not held back");
  await notifier.start();
  notifier.deliver(notice({ content: "again" }));
  assert.equal(w.notifier.delivered.length, 2);
  w.clock.advance(windowMs);
  assert.equal(w.notifier.delivered.length, 3, "start re-enables coalescing");
});

test("a flush that the wrapped notifier rejects is retried and delivered once", (t) => {
  const { w, notifier, windowMs } = build(t);
  w.notifier.failDeliveryWith = new Error("pi rejected");
  notifier.deliver(notice({ content: "kept" }));
  w.clock.advance(windowMs);
  assert.equal(w.notifier.delivered.length, 0);
  w.notifier.failDeliveryWith = undefined;
  w.clock.advance(w.settings.mailbox.deliveryRetryMs);
  assert.deepEqual(
    w.notifier.delivered.map((n) => n.content),
    ["kept"],
  );
  w.clock.advance(w.settings.mailbox.deliveryRetryMs * 5);
  assert.equal(w.notifier.delivered.length, 1);
});

test("retries are bounded: one alert, then the queue waits for the next notice", (t) => {
  const { w, notifier, windowMs } = build(t, { mailbox: { deliveryMaxAttempts: 2 } });
  w.notifier.failDeliveryWith = new Error("pi rejected");
  notifier.deliver(notice({ content: "kept" }));
  w.clock.advance(windowMs);
  for (let i = 0; i < 5; i++) w.clock.advance(w.settings.mailbox.deliveryRetryMs);
  assert.equal(w.notifier.alerts.length, 1);
  assert.match(w.notifier.alerts[0]!.text, /pi rejected/);
  assert.equal(w.clock.pending, 0, "the retry timer stopped");
  w.notifier.failDeliveryWith = undefined;
  notifier.deliver(notice({ content: "next" }));
  w.clock.advance(windowMs);
  assert.equal(w.notifier.delivered[0]!.content, "kept\n\nnext", "nothing queued was lost");
});

test("with coalescing off a rejected notice reaches the caller and is not queued twice", (t) => {
  const { w, notifier } = build(t, { mailbox: { noticeCoalesceMs: 0 } });
  w.notifier.failDeliveryWith = new Error("pi rejected");
  assert.throws(() => notifier.deliver(notice({ content: "x" })), /pi rejected/);
  w.notifier.failDeliveryWith = undefined;
  notifier.deliver(notice({ content: "retry by the caller" }));
  assert.deepEqual(
    w.notifier.delivered.map((n) => n.content),
    ["retry by the caller"],
  );
});

test("stop with a failing wrapped notifier alerts instead of throwing", async (t) => {
  const { w, notifier } = build(t);
  w.notifier.failDeliveryWith = new Error("pi is gone");
  notifier.deliver(notice());
  await notifier.stop();
  assert.equal(w.notifier.alerts.length, 1);
  assert.match(w.notifier.alerts[0]!.text, /pi is gone/);
});

test("pending counts notices accepted but not yet handed on, through a failed flush", (t) => {
  const { w, notifier, windowMs } = build(t);
  assert.equal(notifier.pending(), 0);
  notifier.deliver(notice({ content: "one" }));
  notifier.deliver(notice({ content: "two" }));
  assert.equal(notifier.pending(), 2, "held for the window: accepted, not delivered");
  w.notifier.failDeliveryWith = new Error("pi rejected it");
  w.clock.advance(windowMs);
  assert.equal(notifier.pending(), 2, "a failed flush keeps them pending");
  w.notifier.failDeliveryWith = undefined;
  w.clock.advance(w.settings.mailbox.deliveryRetryMs);
  assert.equal(w.notifier.delivered.length, 1);
  assert.equal(notifier.pending(), 0, "handed on: nothing pending");
});

test("pending counts only notices that will start a turn", (t) => {
  const { notifier } = build(t);
  notifier.deliver(notice({ content: "summary", wake: false }));
  assert.equal(notifier.pending(), 0, "a non-waking notice would never bring the next settle");
  notifier.deliver(notice({ content: "result" }));
  assert.equal(notifier.pending(), 1);
});

test("stop drops what it could not flush: pending is 0, and the loss is logged and alerted", async (t) => {
  const { w, notifier } = build(t);
  w.notifier.failDeliveryWith = new Error("pi is gone");
  notifier.deliver(notice({ content: "one" }));
  notifier.deliver(notice({ content: "two" }));
  assert.equal(notifier.pending(), 2);
  await notifier.stop();
  assert.equal(notifier.pending(), 0, "a stopped notifier holds nothing, so no settle waits on it");
  const logged = w.logger.at("error").map((l) => l.message);
  assert.ok(
    logged.some((m) => /2 queued owner notice\(s\)/.test(m) && /pi is gone/.test(m)),
    `logged: ${logged.join(" | ")}`,
  );
  assert.match(w.notifier.alerts[0]!.text, /2 queued owner notice\(s\).*list_agents/);
});

test("receipt: every merged notice's receipt fires, in order, only when the inner delivery got its own", (t) => {
  const { w, notifier, windowMs } = build(t);
  w.notifier.holdReceipts = true;
  const order: string[] = [];
  notifier.deliver(notice({ content: "one" }), () => order.push("one"));
  notifier.deliver(notice({ content: "two" }), () => order.push("two"));
  w.clock.advance(windowMs - 1);
  assert.deepEqual(order, [], "still in the window: no receipt");
  w.clock.advance(1);
  assert.equal(w.notifier.delivered.length, 1);
  assert.deepEqual(
    order,
    [],
    "handed on but pi has not accepted it: no receipt (negative control)",
  );
  w.notifier.releaseReceipts();
  assert.deepEqual(order, ["one", "two"]);
  w.notifier.releaseReceipts();
  assert.deepEqual(order, ["one", "two"], "once each");
});

/** Delivers "one", whose receipt delivers "two" as the peer service does; gives the receipts seen. */
function chain(notifier: CoalescingNotifier): string[] {
  const received: string[] = [];
  notifier.deliver(notice({ content: "one" }), () => {
    received.push("one");
    if (received.length > 1) return; // a repeated receipt queues nothing, as in the peer service
    notifier.deliver(notice({ content: "two" }), () => received.push("two"));
  });
  return received;
}

test("receipt: a notice queued by a receipt inside the delivery is sent once with coalescing off, and by a stop", async (t) => {
  for (const stopped of [false, true]) {
    const { w, notifier } = build(t, stopped ? {} : { mailbox: { noticeCoalesceMs: 0 } });
    const received = chain(notifier);
    if (stopped) await notifier.stop();
    assert.deepEqual(
      w.notifier.delivered.map((n) => n.content),
      ["one", "two"],
    );
    assert.deepEqual(received, ["one", "two"]);
    assert.equal(notifier.pending(), 0);
  }
});

test("receipt: a notice queued by a receipt that fires inside the delivery is sent next, not taken for sent", (t) => {
  const { w, notifier, windowMs } = build(t);
  const received = chain(notifier);
  w.clock.advance(windowMs);
  assert.deepEqual(received, ["one"], "no receipt for what was not sent");
  assert.equal(notifier.pending(), 1);
  w.clock.advance(windowMs);
  assert.deepEqual(
    w.notifier.delivered.map((n) => n.content),
    ["one", "two"],
  );
  assert.deepEqual(received, ["one", "two"]);
});

test("receipt: a rejected flush gives none until the retry is accepted; coalescing off passes the receipt through", (t) => {
  const { w, notifier, windowMs } = build(t);
  const order: string[] = [];
  w.notifier.failDeliveryWith = new Error("pi rejected it");
  notifier.deliver(notice({ content: "one" }), () => order.push("one"));
  w.clock.advance(windowMs);
  assert.equal(order.length, 0);
  w.notifier.failDeliveryWith = undefined;
  w.clock.advance(w.settings.mailbox.deliveryRetryMs);
  assert.deepEqual(order, ["one"]);

  const off = build(t, { mailbox: { noticeCoalesceMs: 0 } });
  off.notifier.deliver(notice(), () => order.push("direct"));
  assert.deepEqual(order, ["one", "direct"]);
  off.w.notifier.failDeliveryWith = new Error("pi rejected it");
  assert.throws(() => off.notifier.deliver(notice(), () => order.push("rejected")), /rejected/);
  assert.deepEqual(order, ["one", "direct"], "a throw to the caller gives no receipt");
});

test("receipt: a stop that cannot flush, or a crash inside the window, gives no receipt", async (t) => {
  const { w, notifier, windowMs } = build(t);
  const order: string[] = [];
  notifier.deliver(notice({ content: "lost" }), () => order.push("lost"));
  w.clock.advance(windowMs - 1);
  assert.deepEqual(order, [], "a crash here drops the buffer without any receipt");
  w.notifier.failDeliveryWith = new Error("pi is gone");
  await notifier.stop();
  assert.deepEqual(order, []);
});

test("receipt: an inner failure reaches every merged notice's onFailed once and no receipt fires", (t) => {
  const { w, notifier, windowMs } = build(t);
  w.notifier.holdReceipts = true;
  const order: string[] = [];
  const track = (name: string) =>
    [
      () => order.push(`${name} receipt`),
      (error: unknown) => order.push(`${name} failed ${(error as Error).message}`),
    ] as const;
  notifier.deliver(notice({ content: "one" }), ...track("one"));
  notifier.deliver(notice({ content: "two" }), ...track("two"));
  w.clock.advance(windowMs);
  assert.equal(w.notifier.delivered.length, 1);
  w.notifier.failHeld(new Error("pi rejected the merged message"));
  assert.deepEqual(order, [
    "one failed pi rejected the merged message",
    "two failed pi rejected the merged message",
  ]);
  assert.equal(notifier.pending(), 0, "the failed notices are the caller's to redeliver");
});

test("receipt: coalescing off passes the failure callback through", (t) => {
  const off = build(t, { mailbox: { noticeCoalesceMs: 0 } });
  off.w.notifier.holdReceipts = true;
  const order: string[] = [];
  off.notifier.deliver(
    notice(),
    () => order.push("receipt"),
    () => order.push("failed"),
  );
  off.w.notifier.failHeld(new Error("late"));
  off.w.notifier.releaseReceipts();
  assert.deepEqual(order, ["failed"]);
});

test("#387: a lone result, question or held call is delivered at the end of the turn, never inside deliver", (t) => {
  for (const kind of ["result", "ask", "approval"] as const) {
    // The sender itself still shows as open: its result is read before its settled state.
    const { w, notifier } = build(t, undefined, () => new Set(["a"]));
    notifier.deliver(notice({ kind }));
    assert.equal(w.notifier.delivered.length, 0, "the caller is not re-entered");
    assert.equal(notifier.pending(), 1, "counted until it is handed on");
    w.clock.advance(0);
    assert.equal(w.notifier.delivered.length, 1, kind);
    assert.equal(notifier.pending(), 0);
    assert.equal(w.clock.pending, 0, "the window timer is gone");
  }
});

test("#387: what one turn delivers still merges, in order, with every receipt", (t) => {
  const { w, notifier } = build(t, undefined, () => new Set());
  const order: string[] = [];
  for (const from of ["a", "b", "c"])
    notifier.deliver(notice({ content: from, from }), () => order.push(from));
  w.clock.advance(0);
  assert.deepEqual(
    w.notifier.delivered.map((n) => n.content),
    ["a\n\nb\n\nc"],
  );
  assert.deepEqual(order, ["a", "b", "c"]);
});

test("#387: a notice waits the window while another agent is working or it is not known", (t) => {
  for (const open of [new Set(["a", "b"]), undefined]) {
    const { w, notifier, windowMs } = build(t, undefined, () => open);
    notifier.deliver(notice());
    w.clock.advance(windowMs - 1);
    assert.equal(w.notifier.delivered.length, 0);
    w.clock.advance(1);
    assert.equal(w.notifier.delivered.length, 1);
  }
});

test("#387: the last open agent's result ends the window the first one opened", (t) => {
  const { w, notifier } = build(t, undefined, () => new Set(["a", "b"]));
  notifier.deliver(notice({ content: "one", from: "a" }));
  w.clock.advance(10);
  assert.equal(w.notifier.delivered.length, 0, "b is still working");
  notifier.deliver(notice({ content: "two", from: "b" }));
  w.clock.advance(0);
  assert.deepEqual(
    w.notifier.delivered.map((n) => n.content),
    ["one\n\ntwo"],
  );
});

test("#387: a note waits for its sender's result; attention and peer notices alone wait too", (t) => {
  const { w, notifier } = build(t, undefined, () => new Set(["a"]));
  notifier.deliver(notice({ kind: "ownerMessage", content: "note" }));
  w.clock.advance(10);
  assert.equal(w.notifier.delivered.length, 0);
  notifier.deliver(notice({ content: "done" }));
  w.clock.advance(0);
  assert.deepEqual(
    w.notifier.delivered.map((n) => n.content),
    ["note\n\ndone"],
    "one message, so one turn",
  );
  for (const kind of ["attention", "peerMessage"] as const) {
    const idle = build(t, undefined, () => new Set());
    idle.notifier.deliver(notice({ kind }));
    idle.w.clock.advance(idle.windowMs - 1);
    assert.equal(idle.w.notifier.delivered.length, 0, kind);
    idle.w.clock.advance(1);
    assert.equal(idle.w.notifier.delivered.length, 1, kind);
  }
});

test("#387: a rejected lone notice is retried on the retry timer; a new one does not hurry it", (t) => {
  const { w, notifier } = build(t, undefined, () => new Set());
  const { deliveryRetryMs } = w.settings.mailbox;
  w.notifier.failDeliveryWith = new Error("pi rejected");
  notifier.deliver(notice({ content: "one" }));
  w.clock.advance(0);
  w.notifier.failDeliveryWith = undefined;
  notifier.deliver(notice({ content: "two" }));
  w.clock.advance(deliveryRetryMs - 1);
  assert.equal(w.notifier.delivered.length, 0);
  w.clock.advance(1);
  assert.deepEqual(
    w.notifier.delivered.map((n) => n.content),
    ["one\n\ntwo"],
  );
});

test("#387: stop in the same turn flushes once, and a restart checks again", async (t) => {
  const { w, notifier } = build(t, undefined, () => new Set());
  notifier.deliver(notice({ content: "one" }));
  await notifier.stop();
  assert.equal(w.clock.pending, 0);
  w.clock.advance(0);
  assert.equal(w.notifier.delivered.length, 1);
  await notifier.start();
  notifier.deliver(notice({ content: "two" }));
  w.clock.advance(0);
  assert.equal(w.notifier.delivered.length, 2);
});

test("#387: a sibling's note does not count as its result: it is still working, so the window is waited", (t) => {
  const { w, notifier, windowMs } = build(t, undefined, () => new Set(["a", "b"]));
  notifier.deliver(notice({ kind: "ownerMessage", content: "note", from: "b" }));
  notifier.deliver(notice({ content: "done", from: "a" }));
  w.clock.advance(windowMs - 1);
  assert.equal(w.notifier.delivered.length, 0, "b's result may still join");
  w.clock.advance(1);
  assert.deepEqual(
    w.notifier.delivered.map((n) => n.content),
    ["note\n\ndone"],
  );
});
