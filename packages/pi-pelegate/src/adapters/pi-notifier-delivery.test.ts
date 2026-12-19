// Owner delivery through PiNotifier and OwnerWatcher together, against a fake pi that models pi's
// in-memory steering queue (FM-01, FM-24; herdsman issues 926 and 205).
import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { OwnerWatcher } from "@jszaday/pelegate/services/owner-watcher";
import { KINDS } from "@jszaday/pelegate/kinds/registry";
import { serviceWorld } from "@jszaday/pelegate/testing/service-harness";
import { addAgent, writeResult } from "@jszaday/pelegate/testing/messaging-world";
import { PiNotifier, type PiNotifierHost } from "./pi-notifier.ts";
import { settle } from "@jszaday/pelegate/testing/status-world";

type Handler = (event: unknown, ctx: ExtensionContext) => void;

interface AppMessage {
  role: "custom";
  content: unknown;
  details?: unknown;
}

/**
 * Models pi 1.10's AgentSession.sendCustomMessage: a waking message to a streaming session waits in
 * memory (agent.steer/followUp) and reaches the session, with message_end, only when a turn takes
 * it; Escape calls clearQueue, which drops it. pi builds a new message object but keeps `details`.
 * An idle waking send starts a run with the message (message_end follows in the same tick here; pi emits it after preparing the run).
 */
class QueueingPi {
  readonly queue: AppMessage[] = [];
  readonly consumed: AppMessage[] = [];
  streaming = true;
  /** An idle waking send is accepted but pi's run fails to start: no event follows (#157). */
  failStart = false;
  readonly handlers = new Map<string, Set<Handler>>();
  sendMessage = (
    m: { content: unknown; details?: unknown },
    options?: { triggerTurn?: boolean },
  ): void => {
    const app: AppMessage = { role: "custom", content: m.content, details: m.details };
    if (this.streaming && options?.triggerTurn !== false) this.queue.push(app);
    else if (this.failStart && options?.triggerTurn !== false) return;
    else this.#enter(app);
  };
  #enter(app: AppMessage): void {
    this.consumed.push(app);
    for (const h of this.handlers.get("message_end") ?? [])
      h({ type: "message_end", message: app }, ctxFor(this));
  }
  on = (event: string, h: Handler) => {
    const set = this.handlers.get(event) ?? new Set();
    this.handlers.set(event, set);
    set.add(h);
    return () => set.delete(h);
  };
  emit(event: string, ctx: ExtensionContext): void {
    for (const h of this.handlers.get(event) ?? []) h({ type: event }, ctx);
  }
  /** pi: restoreQueuedMessagesToEditor -> session.clearQueue() drops queued custom messages. */
  escapeAbort(): void {
    this.queue.length = 0;
  }
  /** The running turn reaches its steering boundary and consumes the queue. */
  turnBoundary(): void {
    for (const app of this.queue.splice(0)) this.#enter(app);
  }
  /** The run ends (completed or aborted): pi emits agent_settled once idle. */
  settle(): void {
    this.streaming = false;
    this.emit("agent_settled", ctxFor(this));
  }
}

const ctxFor = (pi: QueueingPi) =>
  ({ isIdle: () => !pi.streaming, ui: { notify() {} } }) as unknown as ExtensionContext;

function rig(t: { after(fn: () => unknown): void }) {
  const w = serviceWorld();
  t.after(w.cleanup);
  const pi = new QueueingPi();
  const make = () => {
    const notifier = new PiNotifier({
      pi: pi as unknown as PiNotifierHost,
      clock: w.clock,
      logger: w.deps.logger,
      settings: () => w.deps.settings,
    });
    notifier.attach();
    pi.emit("turn_start", ctxFor(pi));
    const watcher = new OwnerWatcher({
      ...w.deps,
      journal: w.journal,
      store: w.store,
      notifier,
      kinds: KINDS,
    });
    return { notifier, watcher };
  };
  return { w, pi, make };
}

test("FM-01: a result queued in pi's steering queue is not marked processed until pi consumed it", async (t) => {
  const { w, pi, make } = rig(t);
  const agent = await addAgent(w, "worker");
  const stored = await writeResult(w, agent, { text: "the findings" });
  const { watcher } = make();
  await watcher.start();
  assert.equal(
    pi.queue.length,
    1,
    "pi holds the notice in its in-memory queue (owner is streaming)",
  );
  assert.equal(
    w.store.isProcessed(agent.mailbox, "owner", stored.record.id),
    false,
    "queued but not yet consumed by a turn: the record must stay unprocessed",
  );
  pi.escapeAbort(); // owner presses Escape: queued custom message is dropped
  await watcher.stop();
  pi.streaming = false;
  const second = make();
  await second.watcher.start();
  t.after(() => second.watcher.stop());
  assert.equal(pi.consumed.length, 1, "after the Escape the result must still reach the owner");
});

test("FM-01: a queued result is marked processed once the running turn takes it, and is not sent twice", async (t) => {
  const { w, pi, make } = rig(t);
  const agent = await addAgent(w, "worker");
  const stored = await writeResult(w, agent, { text: "the findings" });
  const { watcher } = make();
  await watcher.start();
  t.after(() => watcher.stop());
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), false);
  pi.turnBoundary();
  await settle();
  assert.equal(
    w.store.isProcessed(agent.mailbox, "owner", stored.record.id),
    true,
    "message_end for the notice is the receipt",
  );
  pi.settle();
  await w.clock.advanceAsync(w.deps.settings.mailbox.deliveryRetryMs);
  assert.equal(pi.consumed.length, 1, "a confirmed notice is not failed at agent_settled");
});

test("FM-01: a queued result dropped by Escape is sent again in the same session once the run settles", async (t) => {
  const { w, pi, make } = rig(t);
  const agent = await addAgent(w, "worker");
  const stored = await writeResult(w, agent, { text: "the findings" });
  const { watcher } = make();
  await watcher.start();
  t.after(() => watcher.stop());
  pi.escapeAbort();
  pi.settle();
  assert.equal(pi.consumed.length, 0, "nothing reached the session yet");
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), false);
  await w.clock.advanceAsync(w.deps.settings.mailbox.deliveryRetryMs);
  assert.equal(pi.consumed.length, 1, "the retry delivers it to the now idle owner");
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), true);
});

test("#157: an idle send whose run fails to start is not marked processed and is sent again", async (t) => {
  const { w, pi, make } = rig(t);
  pi.streaming = false;
  pi.failStart = true;
  const agent = await addAgent(w, "worker");
  const stored = await writeResult(w, agent, { text: "the findings" });
  const { watcher } = make();
  await watcher.start();
  t.after(() => watcher.stop());
  assert.equal(pi.consumed.length, 0, "pi accepted the call but never started the run");
  assert.equal(
    w.store.isProcessed(agent.mailbox, "owner", stored.record.id),
    false,
    "sendMessage returning is not a receipt",
  );
  await w.clock.advanceAsync(w.deps.settings.mailbox.runStartConfirmMs);
  assert.equal(
    w.store.isProcessed(agent.mailbox, "owner", stored.record.id),
    false,
    "reported as a failure, so still unprocessed",
  );
  pi.failStart = false; // the cause cleared
  await w.clock.advanceAsync(w.deps.settings.mailbox.deliveryRetryMs);
  assert.equal(pi.consumed.length, 1, "the retry reaches the model");
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), true);
});

test("FM-24: a notice held behind a dialog when /reload disposes the notifier is redelivered once", async (t) => {
  const { w, pi, make } = rig(t);
  pi.streaming = false;
  const agent = await addAgent(w, "worker");
  const stored = await writeResult(w, agent, { text: "held" });
  const first = make();
  pi.emit("ui_prompt_start", ctxFor(pi));
  await settle();
  await first.watcher.start();
  assert.equal(pi.consumed.length, 0, "held behind the dialog");
  await first.watcher.stop();
  first.notifier.dispose(); // session_shutdown(reload): dispose sends what it holds, without a receipt
  const sentAtShutdown = pi.consumed.length;
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), false);
  const second = make();
  await second.watcher.start();
  t.after(() => second.watcher.stop());
  // At-least-once: the shutdown send may or may not survive the reload; the record must not be lost.
  assert.ok(pi.consumed.length >= 1);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), true);
  t.diagnostic(
    `sent at shutdown: ${sentAtShutdown}, total: ${pi.consumed.length} (>1 means a possible duplicate)`,
  );
});

test("FM-24: a result written between watcher stop and the next start is delivered exactly once", async (t) => {
  const { w, pi, make } = rig(t);
  pi.streaming = false;
  const agent = await addAgent(w, "worker");
  const first = make();
  await first.watcher.start();
  await first.watcher.stop();
  first.notifier.dispose();
  await writeResult(w, agent, { text: "written during reload" });
  const second = make();
  await second.watcher.start();
  t.after(() => second.watcher.stop());
  assert.equal(pi.consumed.length, 1);
});
