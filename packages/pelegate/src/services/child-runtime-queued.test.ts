// A host that queues messages and may remove them unseen (ChildSession.sendUserMessage's "queued").
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { exhaustSends, fixture, ready, reload } from "../../test/support/child-runtime-fixture.ts";
import { ScriptedChildSession } from "../../test/support/service-harness.ts";
import type { InjectMode } from "../ports/runtime.ts";

class QueueingSession extends ScriptedChildSession {
  readonly waiting: { text: string; receipt: (taken: boolean | undefined) => void }[] = [];
  failSends = false;
  /** The run was aborted and has not ended. */
  stopping = false;
  /** A run started again before the settle was handled. */
  woken = false;
  override sendUserMessage(
    text: string,
    mode: InjectMode,
    _id?: string,
    receipt?: (taken: boolean | undefined) => void,
  ): "queued" | void {
    if (this.failSends) throw new Error("pi rejected the message");
    super.sendUserMessage(text, mode);
    if ((this.idle && !this.woken) || !receipt) return;
    this.waiting.push({ text, receipt });
    return "queued";
  }
  aborting(): boolean {
    return this.stopping;
  }
  answer(taken: boolean | undefined): void {
    for (const { receipt } of this.waiting.splice(0)) receipt(taken);
  }
}

async function queued(t: TestContext) {
  const session = new QueueingSession();
  const fx = await fixture(t, { session });
  ready(fx.startup);
  session.idle = false;
  const steer = await fx.send.steer(fx.firstRequest, "ALPHA");
  await fx.rt.poll();
  const processed = (id: string) => fx.w.store.isProcessed(fx.mailbox, "child", id);
  /** An aborted run: the host answers for its queue, then hands out the settle. */
  const abortRun = async () => {
    session.answer(false);
    session.idle = true;
    await fx.settle({ aborted: true });
    await fx.rt.poll();
  };
  const toOwner = () => fx.owner().map((r) => (r as { text: string }).text);
  return { fx, session, steer, processed, abortRun, toOwner };
}

test("queued: a stop marks what the session has already taken", async (t) => {
  const q = await queued(t);
  assert.equal(q.processed(q.steer.id), false);
  // Taken while the stop is under way: no further pass runs.
  const stopped = q.fx.rt.stop();
  q.session.answer(true);
  await stopped;
  assert.equal(q.processed(q.steer.id), true);
});

test("queued: a restart delivers again what was never taken", async (t) => {
  const q = await queued(t);
  q.session.idle = true;
  await reload(t, q.fx);
  assert.equal(q.session.injections.filter((i) => i.text.includes("ALPHA")).length, 2);
});

test("queued: an interrupt's text that the abort removed is carried by the next one", async (t) => {
  const q = await queued(t);
  await q.fx.send.interrupt(q.fx.firstRequest, "BRAVO");
  await q.fx.rt.poll();
  // The run after the abort is another one's (a background task woke it), so the text is queued.
  q.session.woken = true;
  await q.fx.settle({ aborted: true });
  q.session.woken = false;
  q.session.idle = false;
  q.session.answer(false);
  await q.fx.rt.whenIdle();
  await q.fx.send.interrupt(q.fx.firstRequest, "CHARLIE");
  await q.fx.rt.poll();
  q.session.idle = true;
  await q.fx.settle({ aborted: true });
  assert.deepEqual(q.session.injections.at(-1)!.text.match(/ALPHA|BRAVO|CHARLIE/g), [
    "ALPHA",
    "BRAVO",
    "CHARLIE",
  ]);
});

test("queued: a reply that an interrupt's abort removed is carried, not lost", async (t) => {
  const session = new QueueingSession();
  const fx = await fixture(t, { session });
  ready(fx.startup);
  const asked = await fx.rt.awaitOwner({ text: "which one?" });
  assert.ok(asked.ok);
  // The child is busy, so the reply is queued as a steer in the host.
  session.idle = false;
  await fx.send.reply(fx.firstRequest, asked.value.askId, "ANSWER");
  await fx.rt.poll();
  session.takesMessages = false;
  await fx.send.interrupt(fx.firstRequest, "BRAVO");
  session.idle = true;
  session.answer(false);
  await fx.settle({ aborted: true });
  await fx.rt.whenIdle();
  session.takesMessages = true;
  await fx.rt.poll();
  assert.deepEqual(session.injections.at(-1)!.text.match(/ANSWER|BRAVO/g), ["ANSWER", "BRAVO"]);
  assert.deepEqual(fx.owner(), []);
});

test("queued: an interrupt that cannot be sent takes its waiting steers to the owner", async (t) => {
  const q = await queued(t);
  await q.fx.send.interrupt(q.fx.firstRequest, "BRAVO");
  await q.fx.rt.poll();
  q.session.failSends = true;
  await q.abortRun();
  await exhaustSends(q.fx);
  assert.match(q.toOwner().join("\n"), /not delivered.*steer "ALPHA"/s);
  assert.equal(q.processed(q.steer.id), true);
});

test("queued: a failed write while the owner is told does not hold up the result", async (t) => {
  const q = await queued(t);
  q.session.answer(false);
  q.session.idle = true;
  q.fx.faults.writeState = 1;
  await q.fx.settle({ aborted: true });
  await q.fx.rt.whenIdle();
  assert.equal(q.fx.state().lifecycle, "settled", "the request is settled");
  await q.fx.w.clock.advanceAsync(q.fx.rt.effectiveSettings().mailbox.childRetryMs);
  await q.fx.rt.whenIdle();
  assert.match(q.toOwner().join("\n"), /not delivered.*steer "ALPHA"/s);
  assert.equal(q.processed(q.steer.id), true);
});

test("queued: what the host cannot tell about is reported as uncertain and not sent again", async (t) => {
  const q = await queued(t);
  await q.fx.send.interrupt(q.fx.firstRequest, "BRAVO");
  await q.fx.rt.poll();
  q.session.answer(undefined);
  q.session.idle = true;
  await q.fx.settle({ aborted: true });
  await q.fx.rt.poll();
  assert.doesNotMatch(q.session.injections.at(-1)!.text, /ALPHA/);
  const told = q.toOwner().join("\n");
  assert.match(told, /may not have been delivered; it was not sent again.*steer "ALPHA"/s);
  assert.doesNotMatch(told, /so it was not delivered/);
  assert.equal(q.processed(q.steer.id), true);
});

test("queued: an uncertain text is not carried even when telling the owner failed", async (t) => {
  const q = await queued(t);
  await q.fx.send.interrupt(q.fx.firstRequest, "BRAVO");
  await q.fx.rt.poll();
  q.session.answer(undefined);
  q.session.idle = true;
  q.fx.faults.writeState = 1;
  await q.fx.settle({ aborted: true });
  await q.fx.rt.whenIdle();
  await q.fx.rt.poll();
  assert.doesNotMatch(q.session.injections.at(-1)!.text, /ALPHA/);
  assert.match(q.toOwner().join("\n"), /may not have been delivered.*steer "ALPHA"/s);
});

test("queued: a removed steer waits for an interrupt that has not been seen yet", async (t) => {
  const q = await queued(t);
  // The host takes no message yet, so the interrupt is still unread when the settle is handled.
  q.session.takesMessages = false;
  await q.fx.send.interrupt(q.fx.firstRequest, "BRAVO");
  q.session.idle = true;
  q.session.answer(false);
  await q.fx.settle({ aborted: true });
  await q.fx.rt.whenIdle();
  q.session.takesMessages = true;
  await q.fx.rt.poll();
  assert.deepEqual(q.session.injections.at(-1)!.text.match(/ALPHA|BRAVO/g), ["ALPHA", "BRAVO"]);
  assert.deepEqual(q.toOwner(), []);
});

test("queued: a steer held behind an interrupt that cannot be sent reaches the owner", async (t) => {
  const q = await queued(t);
  q.session.answer(true);
  // Both in one pass: the steer is read while the run the interrupt aborted is still ending.
  q.session.stopping = true;
  q.session.takesMessages = false;
  await q.fx.send.interrupt(q.fx.firstRequest, "BRAVO");
  const late = await q.fx.send.steer(q.fx.firstRequest, "CHARLIE");
  q.session.takesMessages = true;
  await q.fx.rt.poll();
  assert.equal(q.processed(late.id), false, "held until the interrupt's text goes");
  q.session.stopping = false;
  q.session.failSends = true;
  await q.abortRun();
  await exhaustSends(q.fx);
  assert.match(q.toOwner().join("\n"), /not delivered.*steer "CHARLIE"/s);
  assert.equal(q.processed(late.id), true);
});
