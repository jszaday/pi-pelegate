// Child-runtime tests, split from child-runtime.test.ts to keep each file well under the per-file timeout (#296).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { OWNER_SESSION_ID, SCOPE_ID } from "../../test/support/service-harness.ts";
import { settle, trackUnhandledRejections } from "../../test/support/status-world.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import type { OwnerMessageRecord, ResultRecord } from "../ports/records.ts";
import { ChildRuntime } from "./child-runtime.ts";
import { readMailboxView } from "./status-facts.ts";
import {
  assertEnvelope,
  FlakySession,
  fixture,
  LABEL,
  ready,
  RUN,
  reload,
  exhaustSends,
} from "../../test/support/child-runtime-fixture.ts";

// ---- interrupt ------------------------------------------------------------------------------

test("interrupt: aborts the run, records the marker and ack, continues the same assignment on settle", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  const id = await fx.send.interrupt(fx.firstRequest, "stop that and do this instead");
  await fx.rt.poll();
  assert.equal(fx.session.aborts, 1);
  const s = fx.state();
  assert.equal(s.pendingInterrupt?.recordId, id);
  assert.equal(s.pendingInterrupt?.requestId, fx.firstRequest);
  assert.equal(s.pendingInterrupt?.settledAt, undefined);
  assert.equal(s.lastAck?.recordId, id);
  assert.equal(s.lastAck?.accepted, true);
  assert.equal(fx.session.injections.length, 1, "nothing is injected until the abort settled");

  await fx.settle({ aborted: true });
  assert.equal(fx.results().length, 0, "an interrupt continues the assignment; it is not a result");
  assert.equal(fx.session.injections.length, 2);
  assert.equal(fx.session.injections[1]!.mode, "prompt");
  assertEnvelope(fx.session.injections[1]!.text, "interrupt");
  assert.ok(fx.session.injections[1]!.text.includes("do this instead"));
  assert.equal(fx.state().pendingInterrupt, undefined);
  assert.equal(fx.state().lifecycle, "running");
  assert.equal(fx.state().activeRequestId, fx.firstRequest);

  await fx.settle({ aborted: false, finalText: "did the other thing" });
  assert.equal(fx.results()[0]!.outcome, "completed");
});

test("interrupt #160: two interrupts in one pass reach the session together, in order, once", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "first correction");
  const second = await fx.send.interrupt(fx.firstRequest, "second correction");
  await fx.rt.poll();
  assert.equal(fx.state().pendingInterrupt?.recordId, second);

  await fx.settle({ aborted: true });
  assert.equal(fx.session.injections.length, 2, "one continuation carries both texts");
  const text = fx.session.injections[1]!.text;
  assert.deepEqual(text.match(/first correction|second correction/g), [
    "first correction",
    "second correction",
  ]);
  assert.equal(text.match(/<pelegate /g)?.length, 2, "each keeps its own sender envelope");
  assert.equal(fx.state().pendingInterrupt, undefined);
});

test("interrupt #160: a text that already reached the session is not sent again with the next one", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "first correction");
  await fx.rt.poll();
  await fx.settle({ aborted: true });
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "second correction");
  await fx.rt.poll();
  await fx.settle({ aborted: true });
  assert.equal(fx.session.injections.length, 3);
  assert.doesNotMatch(fx.session.injections[2]!.text, /first correction/);
});

test("interrupt #160: a sent text whose marker could not be cleared does not go with the next one", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "first correction");
  await fx.rt.poll();
  const send = fx.session.sendUserMessage.bind(fx.session);
  fx.session.sendUserMessage = (text, mode) => {
    send(text, mode);
    fx.faults.writeState = 1; // the write that clears the marker
  };
  await fx.settle({ aborted: true });
  assert.ok(fx.state().pendingInterrupt, "the marker is still there");
  fx.session.sendUserMessage = send;
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "second correction");
  await fx.rt.poll();
  assert.equal(fx.state().pendingInterrupt?.earlier, undefined);
  await fx.settle({ aborted: true });
  assert.doesNotMatch(fx.session.injections.at(-1)!.text, /first correction/);
});

test("interrupt #160: a text still waiting for an earlier request does not go with a later one", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "first correction");
  await fx.rt.poll();
  // The assignment ended without a settle reaching this process.
  const { activeRequestId: _, pendingInterrupt: __, ...ended } = fx.state();
  fx.w.store.writeState(fx.mailbox, { ...ended, lifecycle: "settled" });
  const request = await fx.send.request("another task");
  await fx.rt.poll();
  await fx.send.interrupt(request, "second correction");
  await fx.rt.poll();
  await fx.settle({ aborted: true });
  const text = fx.session.injections.at(-1)!.text;
  assert.match(text, /second correction/);
  assert.doesNotMatch(text, /first correction/);
});

test("interrupt #468: a restart that drops an unsent interrupt tells the owner it was not delivered", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "go elsewhere");
  await fx.rt.poll();
  assert.deepEqual(fx.owner(), []);
  await reload(t, fx);
  assert.equal(fx.session.injections.length, 1, "the text is not replayed");
  const notices = fx.owner() as OwnerMessageRecord[];
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.requestId, fx.firstRequest);
  assert.match(notices[0]!.text, /restarted .*was not delivered.*send it again/is);
  assert.doesNotMatch(notices[0]!.text, /may still arrive/, "nothing was handed to the session");
  // The turn's own end can still close the request after the notice was written.
  await fx.settle({ aborted: false, finalText: "the report" });
  assert.equal(fx.results().length, 1);
  assert.match(
    notices[0]!.text,
    /interrupt_agent while the request is open.*resume_agent.*once it has ended/s,
  );
});

test("interrupt #468: after a failed send the notice does not claim to know the outcome", async (t) => {
  const session = new FlakySession("child-session");
  const fx = await fixture(t, { session });
  ready(fx.startup);
  session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "go elsewhere");
  await fx.rt.poll();
  session.failSends = 1;
  await fx.settle({ aborted: true });
  assert.ok(fx.state().pendingInterrupt?.settledAt, "a send was attempted");
  await reload(t, fx);
  const { text } = (fx.owner() as OwnerMessageRecord[])[0]!;
  assert.match(text, /may not have been delivered/);
  assert.match(
    text,
    /may still arrive.*inspect_agent.*interrupt_agent/is,
    "a resend can double it",
  );
  assert.doesNotMatch(text, /not replayed/);
});

test("interrupt #468: no notice for an interrupt that was sent, or that the restart delivers again", async (t) => {
  const sent = await fixture(t);
  ready(sent.startup);
  sent.session.idle = false;
  await sent.send.interrupt(sent.firstRequest, "go elsewhere");
  await sent.rt.poll();
  await sent.settle({ aborted: true });
  await reload(t, sent);
  assert.deepEqual(sent.owner(), []);

  const unmarked = await fixture(t);
  ready(unmarked.startup);
  unmarked.session.idle = false;
  unmarked.w.store.markProcessed = async () => {
    throw new Error("the sequence lock is busy");
  };
  await unmarked.send.interrupt(unmarked.firstRequest, "go elsewhere");
  await unmarked.rt.poll();
  await reload(t, unmarked);
  assert.deepEqual(unmarked.owner(), []);
});

test("interrupt #468: no notice for a request the start ends because its result is logged", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "go elsewhere");
  await fx.rt.poll();
  await fx.rt.stop();
  await fx.w.store.append(fx.mailbox, "result", {
    version: 1,
    id: fx.w.ids.uuid(),
    runId: RUN,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
    createdAt: fx.w.clock.now(),
    kind: "result",
    requestId: fx.firstRequest,
    piSessionId: "child-session",
    outcome: "completed",
    text: "done",
    completedAt: fx.w.clock.now(),
  });
  const next = new ChildRuntime({ ...fx.deps });
  t.after(() => next.stop());
  await next.start();
  await next.poll();
  assert.equal(fx.state().pendingInterrupt, undefined);
  assert.equal(fx.state().interruptNotice, undefined);
  assert.deepEqual(fx.owner(), []);
});

for (const mark of ["saved", "still owed"] as const)
  test(`interrupt #468: a restart during the result retries still says the text was not sent (mark ${mark})`, async (t) => {
    const session = new FlakySession("child-session");
    const fx = await fixture(t, { session });
    ready(fx.startup);
    session.idle = false;
    if (mark === "still owed")
      fx.w.store.markProcessed = async () => {
        throw new Error("the sequence lock is busy");
      };
    await fx.send.interrupt(fx.firstRequest, "go elsewhere");
    await fx.rt.poll();
    session.failSends = Number.MAX_SAFE_INTEGER;
    fx.faults.appendResult = Number.MAX_SAFE_INTEGER;
    await fx.settle({ aborted: true });
    // Stop at the first failed result write: the retries are still running.
    const { childRetryMs } = fx.rt.effectiveSettings().mailbox;
    for (let i = 0; i < 20 && !fx.state().resultError; i++) {
      await fx.w.clock.advanceAsync(childRetryMs);
      await fx.rt.whenIdle();
    }
    assert.ok(fx.state().pendingInterrupt, "the marker is still there");
    fx.faults.appendResult = 0;
    await reload(t, fx);
    assert.equal(fx.state().activeRequestId, undefined);
    const notices = fx.owner() as OwnerMessageRecord[];
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.text, /restarted.*may not have been delivered.*resume_agent/s);
  });

for (const mark of ["saved", "still owed"] as const)
  test(`interrupt #468: result retries that run out say that an unsent interrupt was not delivered (mark ${mark})`, async (t) => {
    const session = new FlakySession("child-session");
    const fx = await fixture(t, { session });
    ready(fx.startup);
    session.idle = false;
    if (mark === "still owed")
      fx.w.store.markProcessed = async () => {
        throw new Error("the sequence lock is busy");
      };
    await fx.send.interrupt(fx.firstRequest, "go elsewhere");
    await fx.rt.poll();
    session.failSends = Number.MAX_SAFE_INTEGER;
    fx.faults.appendResult = Number.MAX_SAFE_INTEGER;
    await fx.settle({ aborted: true });
    await exhaustSends(fx);
    await exhaustSends(fx);
    assert.equal(fx.state().activeRequestId, undefined, "given up");
    const notices = fx.owner() as OwnerMessageRecord[];
    assert.equal(notices.length, 1);
    assert.match(
      notices[0]!.text,
      /could not be saved.*may not have been delivered.*resume_agent/s,
    );
  });

test("interrupt #468: a redelivered interrupt does not hide the earlier text the restart drops", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  const first = await fx.send.interrupt(fx.firstRequest, "first correction");
  const second = await fx.send.interrupt(fx.firstRequest, "second correction");
  const mark = fx.w.store.markProcessed.bind(fx.w.store);
  fx.w.store.markProcessed = async (mailbox, side, id) => {
    if (id === second) throw new Error("the sequence lock is busy");
    await mark(mailbox, side, id);
  };
  await fx.rt.poll();
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", first), true);
  const next = await reload(t, fx);
  const notices = fx.owner() as OwnerMessageRecord[];
  assert.equal(notices.length, 1);
  assert.match(notices[0]!.text, /latest one is delivered again.*earlier .*was not delivered/is);
  fx.session.settle({ aborted: true });
  await next.whenIdle();
  const text = fx.session.injections.at(-1)!.text;
  assert.match(text, /second correction/);
  assert.doesNotMatch(text, /first correction/);
});

test("interrupt #468: a notice that cannot be written does not fail the start", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "go elsewhere");
  await fx.rt.poll();
  const append = fx.w.store.append.bind(fx.w.store);
  fx.w.store.append = async (mailbox, kind, record) => {
    if (kind === "ownerMessage") throw new Error("disk full");
    return append(mailbox, kind, record);
  };
  const next = await reload(t, fx);
  assert.equal(fx.state().pendingInterrupt, undefined);
  assert.deepEqual(fx.owner(), []);

  fx.w.store.append = append;
  await next.poll();
  await next.poll();
  const notices = fx.owner() as OwnerMessageRecord[];
  assert.equal(notices.length, 1, "tried again at the next pass, and written once");
  assert.equal(notices[0]!.requestId, fx.firstRequest);
  assert.equal(fx.state().interruptNotice, undefined);
});

test("interrupt #468: an idle child tries a failed notice again with no wake", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "go elsewhere");
  await fx.rt.poll();
  const append = fx.w.store.append.bind(fx.w.store);
  let failures = 1;
  fx.w.store.append = async (mailbox, kind, record) => {
    if (kind === "ownerMessage" && failures-- > 0) throw new Error("disk full");
    return append(mailbox, kind, record);
  };
  await reload(t, fx);
  assert.deepEqual(fx.owner(), []);
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs);
  assert.equal(fx.owner().length, 1);
});

test("interrupt #468: a notice written but not yet cleared is not written twice", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "go elsewhere");
  await fx.rt.poll();
  const append = fx.w.store.append.bind(fx.w.store);
  fx.w.store.append = async (mailbox, kind, record) => {
    const stored = await append(mailbox, kind, record);
    if (kind === "ownerMessage") fx.faults.writeState = 1; // the write that clears the notice
    return stored;
  };
  const next = await reload(t, fx);
  assert.ok(fx.state().interruptNotice, "still owed");
  await next.poll();
  assert.equal(fx.state().interruptNotice, undefined);
  assert.equal(fx.owner().length, 1);
});

test("interrupt #468: a newer notice does not replace one that is still owed", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "go elsewhere");
  await fx.rt.poll();
  await fx.rt.stop();
  fx.w.store.writeState(fx.mailbox, {
    ...fx.state(),
    interruptNotice: { requestId: fx.firstRequest, text: "an older notice" },
  });
  const next = new ChildRuntime({ ...fx.deps });
  t.after(() => next.stop());
  ready(await next.start());
  const [notice, ...rest] = fx.owner() as OwnerMessageRecord[];
  assert.deepEqual(rest, []);
  assert.match(notice!.text, /^an older notice\n\n.*was not delivered/s);
});

test("interrupt #160: three interrupts in one pass reach the session in order", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  const first = await fx.send.interrupt(fx.firstRequest, "correction one");
  const second = await fx.send.interrupt(fx.firstRequest, "correction two");
  await fx.send.interrupt(fx.firstRequest, "correction three");
  await fx.rt.poll();
  assert.deepEqual(fx.state().pendingInterrupt?.earlier, [first, second]);
  await fx.settle({ aborted: true });
  assert.deepEqual(fx.session.injections.at(-1)!.text.match(/correction (one|two|three)/g), [
    "correction one",
    "correction two",
    "correction three",
  ]);
});

test("interrupt #468: no notice when every interrupt the marker carries is delivered again", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  fx.w.store.markProcessed = async () => {
    throw new Error("the sequence lock is busy");
  };
  await fx.send.interrupt(fx.firstRequest, "first correction");
  await fx.send.interrupt(fx.firstRequest, "second correction");
  await fx.rt.poll();
  await reload(t, fx);
  assert.deepEqual(fx.owner(), []);
  assert.equal(fx.state().interruptNotice, undefined);
});

test("interrupt #468: a notice still owed is written by the next start", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "go elsewhere");
  await fx.rt.poll();
  const append = fx.w.store.append.bind(fx.w.store);
  fx.w.store.append = async (mailbox, kind, record) => {
    if (kind === "ownerMessage") throw new Error("disk full");
    return append(mailbox, kind, record);
  };
  const next = await reload(t, fx);
  await next.stop();
  fx.w.store.append = append;
  const third = new ChildRuntime({ ...fx.deps });
  t.after(() => third.stop());
  ready(await third.start());
  assert.equal(fx.owner().length, 1);
});

/** Holds every processed mark until the returned `open()` runs. */
function gateMarks(fx: Awaited<ReturnType<typeof fixture>>, t: TestContext) {
  const real = fx.w.store.markProcessed.bind(fx.w.store);
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  t.after(open);
  fx.w.store.markProcessed = async (mailbox, side, id) => {
    await gate;
    await real(mailbox, side, id);
  };
  return open;
}

test("interrupt: a settle that arrives while the record's mark is being saved continues once and does not abort again (#190)", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  const open = gateMarks(fx, t);
  await fx.send.interrupt(fx.firstRequest, "do this instead");
  const delivering = fx.rt.poll(); // accepts the interrupt, then waits for its mark
  await fx.settle({ aborted: true }); // hc's Esc settled the run meanwhile: the text goes in
  assert.equal(fx.session.injections.length, 2);
  fx.session.idle = false; // the interrupt text started a new run
  open();
  await delivering;
  assert.equal(fx.session.aborts, 0, "the continued run is not aborted by the late begin");
  assert.equal(fx.session.injections.length, 2, "the interrupt text went in once");
});

test("delivery: a mark whose save rejects leaks nothing: the record is not injected again, is re-marked on the retry, and the next one lands (#190)", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const rejections = trackUnhandledRejections(t);
  const real = fx.w.store.markProcessed.bind(fx.w.store);
  let failures = 1;
  fx.w.store.markProcessed = async (mailbox, side, id) => {
    if (failures-- > 0) throw new Error("SEQ_LOCK_BUSY: the sequence lock stayed busy");
    await real(mailbox, side, id);
  };
  const steer = await fx.send.steer(fx.firstRequest, "adjust");
  await fx.rt.poll();
  assert.equal(
    fx.w.store.isProcessed(fx.mailbox, "child", steer.id),
    false,
    "the save was rejected",
  );
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs);
  assert.equal(
    fx.w.store.isProcessed(fx.mailbox, "child", steer.id),
    true,
    "the retry re-marked it",
  );
  const next = await fx.send.steer(fx.firstRequest, "and again");
  await fx.rt.poll();
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", next.id), true, "the next mark landed");
  assert.equal(fx.session.injections.length, 3, "request and two steers, once each");
  await settle();
  assert.deepEqual(rejections.seen, [], "no unhandled rejection");
});

/**
 * A started child whose store watch is driven by hand: `wake` is what the store calls on a change,
 * and like the real one it also reports the child's own state writes. It does so 1 ms later: with
 * the store's zero delay a retry loop would never let the fake clock advance.
 */
async function watchedChild(t: TestContext) {
  const fx = await fixture(t, { start: false });
  const { store, clock } = fx.w;
  let wake = (): void => undefined;
  store.watch = (_mailbox, onChange) => {
    wake = onChange;
    return () => undefined;
  };
  const writeState = store.writeState.bind(store);
  store.writeState = (mailbox, state) => {
    writeState(mailbox, state);
    clock.setTimeout(() => wake(), 1);
  };
  ready(await fx.rt.start());
  await clock.advanceAsync(1);
  const real = store.markProcessed.bind(store);
  const marks = {
    /** The record whose mark cannot be saved. */
    broken: undefined as string | undefined,
    /** No mark can be saved: they share one file. */
    down: false,
    attempts: 0,
    /** When set, every mark waits for it. */
    gate: undefined as Promise<void> | undefined,
  };
  store.markProcessed = async (mailbox, side, id) => {
    if (marks.down || id === marks.broken) {
      marks.attempts += 1;
      throw new Error("the mark could not be saved");
    }
    await marks.gate;
    return real(mailbox, side, id);
  };
  return {
    fx,
    marks,
    retryMs: fx.rt.effectiveSettings().mailbox.childRetryMs,
    marked: (id: string) => store.isProcessed(fx.mailbox, "child", id),
    /** The store reports a change now. */
    async wake() {
      wake();
      await clock.advanceAsync(0);
    },
  };
}

test("delivery #414: a mark that keeps failing is retried every childRetryMs, and a new interrupt waits no longer than that", async (t) => {
  const { fx, marks, retryMs, marked, wake } = await watchedChild(t);
  fx.session.idle = false;
  const steer = await fx.send.steer(fx.firstRequest, "adjust");
  marks.broken = steer.id;
  await wake();
  assert.equal(marks.attempts, 1, "a wake starts the first attempt at once");
  // Small steps, so that every wake an attempt causes runs before the next one is due.
  for (let i = 0; i < 40; i++) await fx.w.clock.advanceAsync(retryMs / 10);
  assert.equal(marks.attempts, 5, "the first attempt and one per childRetryMs");
  marks.broken = undefined;
  const interrupt = await fx.send.interrupt(fx.firstRequest, "stop that");
  await wake();
  await fx.w.clock.advanceAsync(retryMs);
  assert.equal(marked(steer.id), true);
  assert.equal(marked(interrupt), true, "delivered by the pending retry");
  const next = await fx.send.steer(fx.firstRequest, "and then");
  await wake();
  assert.equal(marked(next.id), true, "with the fault gone a wake delivers at once again");
});

test("delivery #414: a record that arrives while a retry is running is delivered right after it", async (t) => {
  const { fx, marks, retryMs, marked, wake } = await watchedChild(t);
  const steer = await fx.send.steer(fx.firstRequest, "adjust");
  marks.broken = steer.id;
  await wake();
  marks.broken = undefined;
  let open!: () => void;
  marks.gate = new Promise((resolve) => (open = resolve));
  await fx.w.clock.advanceAsync(retryMs);
  assert.equal(marked(steer.id), false, "the retry waits for its mark");
  const next = await fx.send.steer(fx.firstRequest, "and then");
  await wake();
  open();
  await fx.w.clock.advanceAsync(0);
  assert.equal(marked(steer.id), true);
  assert.equal(marked(next.id), true);
});

test("delivery #414 negative control: waiting for a compacting host is no failure, so a wake still delivers at once", async (t) => {
  const { fx, marked, wake } = await watchedChild(t);
  fx.session.takesMessages = false;
  const steer = await fx.send.steer(fx.firstRequest, "adjust");
  await wake();
  assert.equal(marked(steer.id), false);
  fx.session.takesMessages = true;
  await wake();
  assert.equal(marked(steer.id), true);
});

test("#432: the owner's view does not call an applied, unmarked interrupt unacknowledged once a later steer is accepted", async (t) => {
  const { fx, marks, retryMs, marked, wake } = await watchedChild(t);
  fx.session.idle = false;
  marks.down = true;
  const unacknowledged = () =>
    readMailboxView(fx.w.store, fx.rt.effectiveSettings(), fx.mailbox, fx.state()).facts
      .unacknowledged;
  const interrupt = await fx.send.interrupt(fx.firstRequest, "stop that");
  await wake();
  const later = await fx.send.steer(fx.firstRequest, "and then");
  await wake();
  await fx.w.clock.advanceAsync(retryMs);
  assert.equal(fx.state().lastAck?.recordId, later.id);
  assert.equal(marked(interrupt), false);
  assert.equal(unacknowledged(), undefined);
});

for (const later of ["refusal", "approval answer"] as const)
  test(`#466: an applied, unmarked interrupt stays acknowledged after a later ${later}`, async (t) => {
    const { fx, marks, retryMs, marked, wake } = await watchedChild(t);
    fx.session.idle = false;
    marks.down = true;
    const interrupt = await fx.send.interrupt(fx.firstRequest, "stop that");
    await wake();
    if (later === "refusal") await fx.send.steer("99999999-9999-4999-8999-999999999999", "stale");
    else
      await fx.w.store.append(fx.mailbox, "approvalAnswer", {
        version: 1,
        id: fx.w.ids.uuid(),
        runId: fx.state().runId,
        ownerSessionId: fx.state().ownerSessionId,
        scopeId: fx.state().scopeId,
        label: fx.state().label,
        createdAt: fx.w.clock.now(),
        kind: "approvalAnswer",
        requestId: fx.firstRequest,
        decision: "revoke",
        toolName: "bash",
        decidedBy: "owner-session",
      });
    await wake();
    await fx.w.clock.advanceAsync(retryMs);
    assert.notEqual(fx.state().lastAck?.recordId, interrupt, "the later record took lastAck");
    assert.equal(fx.state().lastSequencedId, interrupt);
    assert.equal(marked(interrupt), false);
    const view = readMailboxView(fx.w.store, fx.rt.effectiveSettings(), fx.mailbox, fx.state());
    assert.equal(view.facts.unacknowledged, undefined);
  });

test("interrupt #425: takes effect within childRetryMs although no mark can be saved, once, and in order", async (t) => {
  const { fx, marks, retryMs, marked, wake } = await watchedChild(t);
  fx.session.idle = false;
  marks.down = true;
  const steer = await fx.send.steer(fx.firstRequest, "adjust");
  await wake();
  const interrupt = await fx.send.interrupt(fx.firstRequest, "stop that");
  const later = await fx.send.steer(fx.firstRequest, "and then");
  await wake();
  await fx.w.clock.advanceAsync(retryMs);
  assert.equal(fx.session.aborts, 1, "the run is aborted");
  assert.equal(fx.state().pendingInterrupt?.recordId, interrupt);
  assert.deepEqual(
    fx.session.injections.slice(1).map((i) => /adjust|and then/.exec(i.text)?.[0]),
    ["adjust", "and then"],
    "both steers went in, in order",
  );

  await fx.settle({ aborted: true });
  fx.session.idle = false; // the interrupt's text started a new run
  assert.ok(fx.session.injections.at(-1)!.text.includes("stop that"));
  const attempts = marks.attempts;
  for (let i = 0; i < 40; i++) await fx.w.clock.advanceAsync(retryMs / 10);
  assert.equal(marks.attempts, attempts + 4, "one attempt per childRetryMs, however many are owed");
  marks.down = false;
  await fx.w.clock.advanceAsync(retryMs);
  for (const id of [steer.id, interrupt, later.id]) assert.equal(marked(id), true);
  await wake();
  assert.equal(fx.session.aborts, 1, "the continued run is never aborted again");
  assert.equal(fx.session.injections.length, 4, "request, two steers and the interrupt, once each");
  assert.equal(fx.results().length, 0);
});

test("interrupt #425: its own failing mark neither delays the abort nor repeats it", async (t) => {
  const { fx, marks, retryMs, marked, wake } = await watchedChild(t);
  fx.session.idle = false;
  const interrupt = await fx.send.interrupt(fx.firstRequest, "stop that");
  marks.broken = interrupt;
  await wake();
  assert.equal(fx.session.aborts, 1, "aborted by the attempt whose mark failed");
  await fx.w.clock.advanceAsync(retryMs * 3);
  await fx.settle({ aborted: true });
  fx.session.idle = false;
  await fx.w.clock.advanceAsync(retryMs * 3);
  assert.equal(marks.attempts > 3, true, "the mark is still being retried");
  assert.equal(marked(interrupt), false);
  assert.equal(fx.session.aborts, 1);
  assert.equal(fx.session.injections.length, 2, "the replacement text went in once");
});

test("interrupt #425: a /reload mid-interrupt with its marks unsaved applies the records again in order, once", async (t) => {
  const { fx, marks, retryMs, marked, wake } = await watchedChild(t);
  fx.session.idle = false;
  marks.down = true;
  const steer = await fx.send.steer(fx.firstRequest, "adjust");
  const interrupt = await fx.send.interrupt(fx.firstRequest, "stop that");
  await wake();
  assert.equal(fx.session.aborts, 1);
  await fx.rt.stop();
  const attempts = marks.attempts;
  await fx.w.clock.advanceAsync(retryMs * 4);
  assert.equal(marks.attempts, attempts, "the stopped instance retries nothing");

  const next = new ChildRuntime({ ...fx.deps });
  t.after(() => next.stop());
  ready(await next.start());
  await fx.w.clock.advanceAsync(retryMs * 4);
  assert.equal(fx.session.aborts, 2, "at least once: one abort per process, not one per retry");
  assert.equal(fx.state().pendingInterrupt?.recordId, interrupt);
  fx.session.settle({ aborted: true });
  await next.whenIdle();
  assert.deepEqual(
    fx.session.injections.slice(1).map((i) => /adjust|stop that/.exec(i.text)?.[0]),
    ["adjust", "adjust", "stop that"],
    "the interrupt has the last word",
  );
  marks.down = false;
  await fx.w.clock.advanceAsync(retryMs);
  assert.equal(marked(steer.id) && marked(interrupt), true);
});

test("delivery #425: a new assignment, and an interrupt for it, wait until the marks before them are saved", async (t) => {
  const { fx, marks, retryMs, marked, wake } = await watchedChild(t);
  marks.down = true;
  const steer = await fx.send.steer(fx.firstRequest, "adjust");
  await wake();
  await fx.settle();
  assert.equal(fx.state().completedRequestId, fx.firstRequest);
  const second = await fx.send.request("the second thing");
  const interrupt = await fx.send.interrupt(second, "stop the second");
  await wake();
  await fx.w.clock.advanceAsync(retryMs * 4);
  assert.equal(fx.session.injections.length, 2, "the first request and its steer");
  assert.equal(fx.state().activeRequestId, undefined);
  assert.notEqual(fx.state().lastAck?.recordId, interrupt, "held, not refused as stale");

  marks.down = false;
  await fx.w.clock.advanceAsync(retryMs);
  assert.equal(fx.state().activeRequestId, second, "started by the retry that saved the marks");
  assert.deepEqual(
    fx.session.injections.slice(2).map((i) => /the second thing|stop the second/.exec(i.text)?.[0]),
    ["the second thing", "stop the second"],
  );
  for (const id of [steer.id, second, interrupt]) assert.equal(marked(id), true);
});

test("delivery #425: owed marks do not recreate a mailbox the owner removed", async (t) => {
  const { fx, marks, retryMs, wake } = await watchedChild(t);
  marks.down = true;
  await fx.send.steer(fx.firstRequest, "adjust");
  await wake();
  fx.w.store.remove(fx.mailbox);
  marks.down = false;
  await fx.w.clock.advanceAsync(retryMs * 20);
  assert.equal(existsSync(fx.mailbox), false);
  const retries = fx.w.logger.at("warn").filter((l) => /delivery failed, retrying/.test(l.message));
  assert.equal(retries.length, 1, "the failed mark itself; the removed mailbox is not reported");
});

test("delivery #425: one read that finds no state neither forgets an owed mark nor strands the request waiting for it", async (t) => {
  const { fx, marks, retryMs, marked, wake } = await watchedChild(t);
  await fx.settle();
  const second = await fx.send.request("the second thing");
  marks.down = true;
  await wake();
  await fx.settle();
  assert.equal(fx.state().completedRequestId, second);
  assert.equal(marked(second), false);

  const third = await fx.send.request("the third thing");
  await wake();
  const { store } = fx.w;
  const readState = store.readState.bind(store);
  store.readState = () => undefined;
  await fx.w.clock.advanceAsync(retryMs);
  store.readState = readState;
  assert.equal(fx.state().activeRequestId, undefined, "the third waits for the owed mark");
  marks.down = false;
  await fx.w.clock.advanceAsync(retryMs * 2); // no wake from the mailbox
  assert.equal(marked(second), true, "a finished request must not run again after a restart");
  assert.equal(fx.state().activeRequestId, third);

  await fx.rt.stop();
  const next = new ChildRuntime({ ...fx.deps });
  t.after(() => next.stop());
  ready(await next.start());
  await next.poll();
  assert.equal(fx.session.injections.length, 3, "three requests, once each");
});

test("delivery #425: an owed mark is saved although a later record keeps failing", async (t) => {
  const { fx, marks, retryMs, marked, wake } = await watchedChild(t);
  const first = await fx.send.steer(fx.firstRequest, "adjust");
  marks.down = true;
  await wake();
  marks.down = false;
  fx.faults.writeState = Number.POSITIVE_INFINITY;
  const second = await fx.send.steer(fx.firstRequest, "and then");
  await fx.w.clock.advanceAsync(retryMs * 3);
  assert.equal(marked(second.id), false, "its state write still fails");
  assert.equal(marked(first.id), true);
  fx.faults.writeState = 0;
  await fx.w.clock.advanceAsync(retryMs);
  assert.equal(marked(second.id), true);
  assert.equal(fx.session.injections.length, 3, "request and two steers, once each");
});

test("interrupt #425: while a mark is owed, the abort does not wait for the interrupt's own save", async (t) => {
  const { fx, marks, retryMs, wake } = await watchedChild(t);
  fx.session.idle = false;
  const steer = await fx.send.steer(fx.firstRequest, "adjust");
  marks.broken = steer.id;
  await wake();
  let open!: () => void;
  marks.gate = new Promise((resolve) => (open = resolve)); // a save that is slow, not failing
  t.after(open);
  await fx.send.interrupt(fx.firstRequest, "stop that");
  await fx.w.clock.advanceAsync(retryMs);
  assert.equal(fx.session.aborts, 1);
});

test("delivery #425: a failed mark is retried with no wake from the mailbox", async (t) => {
  const fx = await fixture(t, { start: false });
  const { store, clock } = fx.w;
  store.watch = () => () => undefined;
  ready(await fx.rt.start());
  const real = store.markProcessed.bind(store);
  store.markProcessed = async () => {
    throw new Error("the mark could not be saved");
  };
  const steer = await fx.send.steer(fx.firstRequest, "adjust");
  await fx.rt.poll();
  store.markProcessed = real;
  await clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs);
  assert.equal(store.isProcessed(fx.mailbox, "child", steer.id), true);
});

test("delivery: a poll while a mark is being saved injects nothing twice, and stop waits for the mark (#190)", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const open = gateMarks(fx, t);
  const steer = await fx.send.steer(fx.firstRequest, "adjust");
  const delivering = fx.rt.poll();
  await fx.rt.poll(); // folded into the pass in progress
  assert.equal(fx.session.injections.length, 2, "request and steer, once each");
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", steer.id), false);
  let stopped = false;
  const stopping = fx.rt.stop().then(() => (stopped = true));
  await settle();
  assert.equal(stopped, false, "stop waits for the save");
  open();
  await stopping;
  await delivering;
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", steer.id), true);
  assert.equal(fx.session.injections.length, 2, "nothing was injected again");
});

test("interrupt: hc's Esc settling before the watcher saw the record still continues, no result", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "new direction");
  await fx.settle({ aborted: true });
  assert.equal(fx.results().length, 0);
  assert.equal(fx.session.injections.length, 2);
  assert.ok(fx.session.injections[1]!.text.includes("new direction"));
  assert.equal(fx.session.aborts, 0, "already idle: nothing to abort");
  assert.equal(fx.state().pendingInterrupt, undefined);
});

test("interrupt: an interrupt for an idle child continues at once", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  await fx.send.interrupt(fx.firstRequest, "redirect");
  await fx.rt.poll();
  assert.equal(fx.session.aborts, 0);
  assert.equal(fx.session.injections.length, 2);
  assert.equal(fx.state().pendingInterrupt, undefined);
});

test("#385: records that arrive while the host compacts stay unmarked and are delivered once it is done", async (t) => {
  const fx = await fixture(t, {
    settings: settingsWith({ mailbox: { resultWriteMaxAttempts: 2 } }),
  });
  ready(fx.startup);
  const { childRetryMs } = fx.rt.effectiveSettings().mailbox;
  fx.session.idle = false;
  fx.session.takesMessages = false;
  const id = await fx.send.interrupt(fx.firstRequest, "redirect");
  await fx.rt.poll();
  await fx.w.clock.advanceAsync(childRetryMs * 5);
  assert.equal(fx.session.injections.length, 1, "only the first request");
  assert.equal(fx.session.aborts, 0, "the compaction is not aborted either");
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", id), false);

  fx.session.idle = true;
  fx.session.takesMessages = true;
  await fx.w.clock.advanceAsync(childRetryMs);
  await fx.rt.whenIdle();
  assert.equal(fx.session.injections.length, 2);
  assert.ok(fx.session.injections[1]!.text.includes("redirect"));
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", id), true);
  assert.equal(fx.state().lastAck?.accepted, true, "waiting used up no attempts");
});

test("#385: a new assignment that arrives while the host compacts starts without another event", async (t) => {
  const fx = await fixture(t, { start: false });
  // No watcher: only the runtime's own retry can find the record again.
  fx.w.store.watch = () => () => undefined;
  ready(await fx.rt.start());
  await fx.settle({ aborted: false, finalText: "done" });
  fx.session.idle = false;
  fx.session.takesMessages = false;
  const id = await fx.send.request("the next thing");
  await fx.rt.poll();
  assert.equal(fx.session.injections.length, 1);
  fx.session.idle = true;
  fx.session.takesMessages = true;
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs);
  await fx.rt.whenIdle();
  assert.equal(fx.session.injections.length, 2);
  assert.equal(fx.state().activeRequestId, id);
});

test("#385: a compaction that begins between two records holds the second", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.steer(fx.firstRequest, "first steer");
  const second = await fx.send.steer(fx.firstRequest, "second steer");
  const send = fx.session.sendUserMessage.bind(fx.session);
  fx.session.sendUserMessage = (text, mode) => {
    send(text, mode);
    fx.session.takesMessages = false;
  };
  await fx.rt.poll();
  assert.equal(fx.session.injections.length, 2, "the request and the first steer");
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", second.id), false);
  fx.session.takesMessages = true;
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs);
  await fx.rt.whenIdle();
  assert.equal(fx.session.injections.length, 3);
});

test("#385: an interrupt continuation waits for a compaction that began when the run was aborted", async (t) => {
  const fx = await fixture(t, {
    settings: settingsWith({ mailbox: { resultWriteMaxAttempts: 2 } }),
  });
  ready(fx.startup);
  const { childRetryMs } = fx.rt.effectiveSettings().mailbox;
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "redirect");
  await fx.rt.poll();
  fx.session.takesMessages = false;
  await fx.settle({ aborted: true });
  await fx.w.clock.advanceAsync(childRetryMs * 5);
  assert.equal(fx.session.injections.length, 1);
  assert.equal(fx.results().length, 0, "still pending, not given up");
  fx.session.takesMessages = true;
  await fx.w.clock.advanceAsync(childRetryMs);
  await fx.rt.whenIdle();
  assert.equal(fx.session.injections.length, 2);
  assert.equal(fx.state().pendingInterrupt, undefined);
});

test("interrupt #478: a run that ends normally still gets the text before the request settles", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "do this instead");
  await fx.rt.poll();
  await fx.settle({ aborted: false, finalText: "made without the correction" });
  assert.equal(fx.results().length, 0);
  assert.equal(fx.session.injections.length, 2);
  assert.match(fx.session.injections[1]!.text, /do this instead/);
  assert.equal(fx.state().pendingInterrupt, undefined);
  assert.deepEqual(fx.owner(), [], "sent, so the owner is told nothing");

  await fx.settle({ aborted: false, finalText: "corrected" });
  assert.equal(fx.session.injections.length, 2);
  assert.deepEqual(
    fx.results().map((r) => (r as ResultRecord).text),
    ["corrected"],
  );
});

test("interrupt #478: an interrupt during a question's run is sent when the run after the reply ends", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const ask = await fx.rt.awaitOwner({ text: "which one?" });
  assert.ok(ask.ok);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "do this instead");
  await fx.rt.poll();
  await fx.settle({ aborted: true });
  fx.session.idle = true;
  await fx.send.reply(fx.firstRequest, ask.value.askId, "the first");
  await fx.rt.poll();
  fx.session.idle = false;
  await fx.settle({ aborted: false, finalText: "made without the correction" });
  assert.equal(fx.results().length, 0);
  assert.match(fx.session.injections.at(-1)!.text, /do this instead/);
});

test("interrupt #545: a reply held while the child is busy is delivered once, and the interrupt still lands", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const ask = await fx.rt.awaitOwner({ text: "which one?" });
  assert.ok(ask.ok);
  // The child is busy, so a reply sent now is held, not injected.
  fx.session.idle = false;
  const replyId = await fx.send.reply(fx.firstRequest, ask.value.askId, "the answer");
  await fx.rt.poll();
  assert.equal(fx.session.injections.length, 1, "held while the session is busy");
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", replyId), false);
  // An interrupt reaches the busy child and aborts it.
  await fx.send.interrupt(fx.firstRequest, "do this instead");
  await fx.rt.poll();
  await fx.settle({ aborted: true });
  // The reply's turn ran (delivered on the settle above) and ends; the interrupt then continues.
  fx.session.idle = false;
  await fx.settle({ aborted: false, finalText: "made with the correction" });
  const replies = fx.session.injections.filter((i) => i.text.includes("the answer"));
  assert.equal(replies.length, 1, "the reply is delivered exactly once, not lost or doubled");
  assert.ok(
    fx.session.injections.some((i) => i.text.includes("do this instead")),
    "the interrupt text is delivered too",
  );
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", replyId), true);
});

test("interrupt #478: a record not yet seen when the run ends is sent, not refused", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  await fx.send.interrupt(fx.firstRequest, "do this instead");
  await fx.settle({ aborted: false, finalText: "made without the correction" });
  assert.equal(fx.results().length, 0);
  assert.match(fx.session.injections.at(-1)!.text, /do this instead/);
});

test("interrupt #478: after the text was sent, a normal end settles even with the marker left", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "do this instead");
  await fx.rt.poll();
  const send = fx.session.sendUserMessage.bind(fx.session);
  fx.session.sendUserMessage = (text, mode) => {
    send(text, mode);
    fx.faults.writeState = 1; // the write that clears the marker
  };
  await fx.settle({ aborted: true });
  assert.ok(fx.state().pendingInterrupt);
  await fx.settle({ aborted: false, finalText: "corrected" });
  assert.equal(fx.results().length, 1);
  assert.equal(fx.session.injections.length, 2);
});

test("interrupt #478: an unreadable interrupt listing at a normal end does not lose the result", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const list = fx.w.store.list.bind(fx.w.store);
  let failures = 1;
  fx.w.store.list = ((mailbox, kinds, options) => {
    if (kinds?.join() === "interrupt" && failures-- > 0) throw new Error("input/output error");
    return list(mailbox, kinds, options);
  }) as typeof fx.w.store.list;
  await fx.settle({ aborted: false, finalText: "the answer" });
  assert.deepEqual(
    fx.results().map((r) => (r as ResultRecord).text),
    ["the answer"],
  );
});

for (const seen of ["seen before", "first seen when"] as const)
  test(`interrupt #478: a text ${seen} the run ends and never sent leaves the run its result`, async (t) => {
    const session = new FlakySession("child-session");
    const fx = await fixture(t, { session });
    ready(fx.startup);
    session.failSends = Number.MAX_SAFE_INTEGER;
    if (seen === "seen before") {
      session.idle = false;
      await fx.send.interrupt(fx.firstRequest, "do this instead");
      await fx.rt.poll();
      session.idle = true;
    } else await fx.send.interrupt(fx.firstRequest, "do this instead");
    await fx.settle({ aborted: false, finalText: "made without the correction" });
    await exhaustSends(fx);
    const [result, ...rest] = fx.results() as ResultRecord[];
    assert.deepEqual(rest, []);
    assert.equal(result!.outcome, "completed");
    assert.equal(result!.text, "made without the correction");
    const notices = fx.owner() as OwnerMessageRecord[];
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.text, /was not applied.*without it.*resume_agent/is);
    assert.equal(fx.state().pendingInterrupt, undefined);
    assert.equal(fx.state().interruptNotice, undefined);
  });

test("interrupt #478: a run's result kept after a failed send still waits for delegated work", async (t) => {
  const session = new FlakySession("child-session");
  let working = true;
  const fx = await fixture(t, { session, deps: { shouldDeferSettle: () => working } });
  ready(fx.startup);
  session.failSends = Number.MAX_SAFE_INTEGER;
  session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "do this instead");
  await fx.rt.poll();
  session.idle = true;
  await fx.settle({ aborted: false, finalText: "made without the correction" });
  await exhaustSends(fx);
  assert.equal(fx.results().length, 0);
  assert.equal(fx.owner().length, 1, "the owner is told without waiting");
  working = false;
  await fx.settle({ aborted: false, finalText: "with the reports" });
  assert.equal((fx.results()[0] as ResultRecord).text, "with the reports");
});

test("interrupt: a bare abort with no interrupt record is an interrupted result", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  fx.session.idle = false;
  await fx.settle({ aborted: true, finalText: "half an answer" });
  const [result] = fx.results();
  assert.equal(result!.outcome, "interrupted");
  assert.equal(result!.error?.code, "aborted");
  assert.equal(result!.text, undefined, "partial text of a cancelled run is not a result");
  assert.equal(fx.state().lifecycle, "settled");
});

test("interrupt: a continuation that cannot be sent ends as an interrupted result after the retry budget", async (t) => {
  const session = new FlakySession();
  const fx = await fixture(t, {
    session,
    settings: settingsWith({ mailbox: { resultWriteMaxAttempts: 2 } }),
  });
  ready(fx.startup);
  session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "go elsewhere");
  await fx.rt.poll();
  session.failSends = 10;
  session.settle({ aborted: true });
  await fx.rt.whenIdle();
  assert.equal(fx.results().length, 0, "first attempt failed, retry pending");
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs);
  await fx.rt.whenIdle();
  const [result] = fx.results();
  assert.equal(result!.outcome, "interrupted");
  assert.equal(fx.state().pendingInterrupt, undefined);
});
