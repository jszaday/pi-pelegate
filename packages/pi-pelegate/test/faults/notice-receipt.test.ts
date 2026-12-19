// Fault injection for owner-notice delivery receipts: a record is marked processed only once pi has
// its notice. Real OwnerWatcher, CoalescingNotifier and PiNotifier over a fake pi; the "crash" is
// dropping the buffers without a flush, and the "restart" is a fresh watcher and notifiers on the
// same store.

import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PiNotifier, type PiNotifierHost } from "../../src/adapters/pi-notifier.ts";
import { CoalescingNotifier } from "@jszaday/pelegate/services/owner-notices";
import { OwnerWatcher } from "@jszaday/pelegate/services/owner-watcher";
import { addAgent, pollWatchers, writeResult } from "@jszaday/pelegate/testing/messaging-world";
import { serviceWorld, type ServiceWorld } from "@jszaday/pelegate/testing/service-harness";
import { settle, settleUntil } from "@jszaday/pelegate/testing/status-world";

type After = { after(fn: () => unknown): void };
type Handler = (event: unknown, ctx: ExtensionContext) => void;

/** A fake pi that keeps what it was sent and its event handlers. */
class FakePi {
  readonly sent: string[] = [];
  readonly handlers = new Map<string, Set<Handler>>();
  /** Calls (0-based, over the whole run) that pi rejects: at once, or after accepting the call. */
  readonly reject = new Map<number, "sync" | "async">();
  #calls = 0;
  sendMessage = (
    message: { content: unknown },
    options?: { triggerTurn?: boolean; deliverAs?: string },
  ): unknown => {
    const mode = this.reject.get(this.#calls++);
    if (mode === "sync") throw new Error("pi rejected the message");
    this.sent.push(String(message.content));
    // The context is always idle here, so a waking send starts a run; this fake emits its
    // message_end inside the call, where pi emits it a moment later.
    if (mode !== "async" && options?.triggerTurn !== false && options?.deliverAs === undefined) {
      const appended = { role: "custom", ...message };
      for (const handler of this.handlers.get("message_end") ?? [])
        handler({ type: "message_end", message: appended }, this.#ctx());
    }
    return mode === "async" ? Promise.reject(new Error("pi rejected the message late")) : undefined;
  };
  on = (event: string, handler: Handler): (() => void) => {
    const set = this.handlers.get(event) ?? new Set();
    this.handlers.set(event, set);
    set.add(handler);
    return () => set.delete(handler);
  };
  #ctx(): ExtensionContext {
    return {
      isIdle: () => true,
      ui: { notify: () => undefined },
    } as unknown as ExtensionContext;
  }
  emit(event: string): void {
    const ctx = this.#ctx();
    for (const handler of this.handlers.get(event) ?? []) handler({ type: event }, ctx);
  }
}

/** One pi process: fake pi, PiNotifier, CoalescingNotifier and an OwnerWatcher on `w`'s store. */
async function ownerProcess(
  t: After,
  w: ServiceWorld,
  coalesce: boolean,
  prepare?: (pi: FakePi) => void,
) {
  const pi = new FakePi();
  prepare?.(pi);
  const settings = coalesce
    ? w.settings
    : { ...w.settings, mailbox: { ...w.settings.mailbox, noticeCoalesceMs: 0 } };
  const piNotifier = new PiNotifier({
    pi: pi as unknown as PiNotifierHost,
    clock: w.clock,
    logger: w.logger,
    settings: () => settings,
  });
  const detach = piNotifier.attach();
  t.after(detach);
  pi.emit("session_start");
  await settle();
  const coalescer = new CoalescingNotifier({
    inner: piNotifier,
    clock: w.clock,
    logger: w.logger,
    settings: () => settings,
  });
  const watcher = new OwnerWatcher({
    ...w.deps,
    journal: w.journal,
    settings,
    store: w.store,
    notifier: coalescer,
  });
  await watcher.start();
  await settle();
  t.after(() => watcher.stop());
  return { pi, piNotifier, coalescer, watcher };
}

const world = (t: After): ServiceWorld => {
  const w = serviceWorld();
  t.after(w.cleanup);
  return w;
};

test("pi exits while a notice is held for a dialog: the record stays unprocessed and a fresh watcher redelivers it", async (t) => {
  const w = world(t);
  const agent = await addAgent(w, "worker");
  const stored = await writeResult(w, agent, { text: "held behind a dialog" });
  const dying = await ownerProcess(t, w, false);
  dying.pi.emit("ui_prompt_start");
  await settle();
  // The dialog opened after the watcher's first pass, so deliver again through a new record.
  const second = await writeResult(w, agent, {
    text: "arrives during the dialog",
    requestId: w.ids.uuid(),
  });
  pollWatchers(w);
  await settle();
  assert.equal(dying.pi.sent.length, 1, "the first notice reached pi before the dialog opened");
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), true);
  assert.equal(
    w.store.isProcessed(agent.mailbox, "owner", second.record.id),
    false,
    "held for the dialog: pi does not have it, so it is not processed",
  );
  await dying.watcher.stop();
  await dying.coalescer.stop();
  dying.piNotifier.dispose(); // pi exits with the dialog still open
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", second.record.id), false);

  const fresh = await ownerProcess(t, w, false);
  assert.equal(fresh.pi.sent.length, 1, "redelivered to the restarted pi");
  assert.match(fresh.pi.sent[0]!, /arrives during the dialog/);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", second.record.id), true);
});

test("a dialog that closes marks the held record once pi has it", async (t) => {
  const w = world(t);
  const agent = await addAgent(w, "worker");
  const proc = await ownerProcess(t, w, false);
  proc.pi.emit("ui_prompt_start");
  await settle();
  const stored = await writeResult(w, agent, { text: "during the dialog" });
  pollWatchers(w);
  await settle();
  assert.equal(proc.pi.sent.length, 0);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), false);
  proc.pi.emit("ui_prompt_end");
  await settle();
  assert.equal(proc.pi.sent.length, 1);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), true);
});

test("a crash inside the coalescing window leaves the records unprocessed and a fresh watcher redelivers them", async (t) => {
  const w = world(t);
  const agent = await addAgent(w, "worker");
  const one = await writeResult(w, agent, { text: "first", requestId: w.ids.uuid() });
  const two = await writeResult(w, agent, { text: "second", requestId: w.ids.uuid() });
  const dying = await ownerProcess(t, w, true);
  assert.equal(dying.pi.sent.length, 0, "buffered in the window");
  assert.equal(dying.coalescer.pending(), 2);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", one.record.id), false);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", two.record.id), false);
  // Crash: no stop, no flush; the window never closes for this process.
  await dying.watcher.stop();

  const fresh = await ownerProcess(t, w, true);
  w.clock.advance(w.settings.mailbox.noticeCoalesceMs);
  // The crashed process's coalescer fires on the same clock and marks too, so the two writers
  // can queue behind each other for the mailbox lock.
  await settleUntil(() => w.store.isProcessed(agent.mailbox, "owner", two.record.id));
  assert.equal(fresh.pi.sent.length, 1, "one merged message with both records");
  assert.match(fresh.pi.sent[0]!, /first/);
  assert.match(fresh.pi.sent[0]!, /second/);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", one.record.id), true);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", two.record.id), true);
});

test("disposing the pi notifier inside the window leaves the records unprocessed", async (t) => {
  const w = world(t);
  const agent = await addAgent(w, "worker");
  const stored = await writeResult(w, agent, { text: "buffered" });
  const proc = await ownerProcess(t, w, true);
  proc.piNotifier.dispose(); // out of the documented order: the coalescer's flush now throws
  await proc.coalescer.stop();
  assert.equal(proc.pi.sent.length, 0);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), false);
});

test("the happy path marks after the window closes and pi accepted the merged message", async (t) => {
  const w = world(t);
  const agent = await addAgent(w, "worker");
  const stored = await writeResult(w, agent, { text: "normal" });
  const proc = await ownerProcess(t, w, true);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), false);
  w.clock.advance(w.settings.mailbox.noticeCoalesceMs);
  await settle();
  assert.equal(proc.pi.sent.length, 1);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), true);
  pollWatchers(w);
  await settle();
  assert.equal(proc.pi.sent.length, 1, "delivered once");
});

test("a clean shutdown (watcher stop, coalescer stop, then dispose) still marks the buffered records", async (t) => {
  const w = world(t);
  const agent = await addAgent(w, "worker");
  const stored = await writeResult(w, agent, { text: "buffered at shutdown" });
  const proc = await ownerProcess(t, w, true);
  await proc.watcher.stop();
  await proc.coalescer.stop();
  proc.piNotifier.dispose();
  assert.equal(proc.pi.sent.length, 1);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), true);
});

test("pi accepts a notice and rejects it later: the record is delivered again and the later ones are marked after it", async (t) => {
  const w = world(t);
  const agent = await addAgent(w, "worker");
  const first = await writeResult(w, agent, {
    text: "rejected late",
    requestId: w.ids.uuid(),
  });
  const second = await writeResult(w, agent, {
    text: "accepted",
    requestId: w.ids.uuid(),
  });
  const proc = await ownerProcess(t, w, false, (pi) => pi.reject.set(0, "async"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(proc.pi.sent.length, 2, "both reached pi once");
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", first.record.id), false);
  assert.equal(
    w.store.isProcessed(agent.mailbox, "owner", second.record.id),
    false,
    "received, but waits behind the rejected record (sequence order)",
  );
  w.clock.advance(w.settings.mailbox.deliveryRetryMs);
  await settle();
  assert.equal(proc.pi.sent.length, 3, "only the rejected record is redelivered");
  assert.match(proc.pi.sent[2]!, /rejected late/);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", first.record.id), true);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", second.record.id), true);
  w.clock.advance(w.settings.mailbox.deliveryRetryMs * 3);
  await settle();
  assert.equal(proc.pi.sent.length, 3, "nothing more is delivered");
});

test("a held notice that pi rejects on release is delivered again and the later records are marked after it", async (t) => {
  const w = world(t);
  const agent = await addAgent(w, "worker");
  const proc = await ownerProcess(t, w, false, (pi) => pi.reject.set(0, "sync"));
  proc.pi.emit("ui_prompt_start");
  await settle();
  const first = await writeResult(w, agent, {
    text: "held, rejected on release",
    requestId: w.ids.uuid(),
  });
  const second = await writeResult(w, agent, {
    text: "held, accepted",
    requestId: w.ids.uuid(),
  });
  pollWatchers(w);
  await settle();
  assert.equal(proc.pi.sent.length, 0, "both are held for the dialog");
  proc.pi.emit("ui_prompt_end");
  await settle();
  assert.equal(proc.pi.sent.length, 1, "the second was accepted; the first was rejected");
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", first.record.id), false);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", second.record.id), false);
  w.clock.advance(w.settings.mailbox.deliveryRetryMs);
  await settle();
  assert.equal(proc.pi.sent.length, 2);
  assert.match(proc.pi.sent[1]!, /held, rejected on release/);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", first.record.id), true);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", second.record.id), true);
});
