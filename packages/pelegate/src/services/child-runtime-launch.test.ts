// The launch turn (#367): the first record goes to the host's own first turn, later ones through
// sendUserMessage.
import assert from "node:assert/strict";
import test from "node:test";
import { ScriptedChildSession } from "../../test/support/service-harness.ts";
import type { LaunchTurn } from "../ports/runtime.ts";
import { settle, settleUntil } from "../../test/support/status-world.ts";
import { assertEnvelope, fixture, ready } from "../../test/support/child-runtime-fixture.ts";

/** A session whose host starts the first turn itself and asks the runtime for its text. */
class LaunchSession extends ScriptedChildSession {
  accept = true;
  registrations = 0;
  turn: LaunchTurn | undefined;
  onLaunchTurn(turn: LaunchTurn): boolean {
    this.registrations += 1;
    if (!this.accept) return false;
    this.turn = turn;
    return true;
  }
  #registered(): LaunchTurn {
    assert.ok(this.turn, "the runtime registered for the launch turn");
    return this.turn;
  }
  /** What pi's `input` handler does when the launch marker arrives on an idle pi. */
  ask(): Promise<string | undefined> {
    return this.#registered().take();
  }
  /** pi was busy at the marker, or another run started first. */
  decline(): void {
    this.#registered().decline();
  }
  /** The launch turn's run started (pi's `agent_start`). */
  started(): void {
    this.idle = false;
    this.#registered().started();
  }
}

const STARTUP_MS = 300000; // the default launch.startupTimeoutMs

/** A fixture whose starting state names its request, as the owner writes it, then started. */
async function ownerFixture(t: Parameters<typeof fixture>[0], session: LaunchSession) {
  const fx = await fixture(t, { session, start: false });
  fx.w.store.writeState(fx.mailbox, { ...fx.state(), activeRequestId: fx.firstRequest });
  ready(await fx.rt.start());
  return fx;
}

test("#367: the first request waits for the launch turn, unmarked, and is never sent with sendUserMessage", async (t) => {
  const session = new LaunchSession();
  const fx = await fixture(t, { session });
  assert.equal(ready(fx.startup), fx.firstRequest);
  assert.equal(session.registrations, 1);
  assert.equal(session.injections.length, 0, "held for the launch turn");
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest), false);
  assert.equal(fx.state().lifecycle, "starting", "no state is written until the host takes it");
  assert.equal(fx.w.store.readStartup(fx.mailbox)?.status, "ready", "startup is unaffected");

  const text = await session.ask();
  assertEnvelope(text!, "request");
  assert.ok(text!.includes("do the thing"));
  await fx.rt.poll();
  await settle();
  assert.equal(
    fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest),
    false,
    "taken, but not accepted until its run started",
  );
  assert.equal(fx.state().lifecycle, "starting");
  session.started();
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  assert.equal(fx.state().lifecycle, "accepted");
  assert.equal(fx.state().activeRequestId, fx.firstRequest);
  assert.equal(fx.state().lastAck?.recordId, fx.firstRequest);
  assert.equal(session.injections.length, 0, "the request reached the session only once");
  assert.equal(await session.ask(), undefined, "a second ask gets nothing");
});

test("#367: a host that asks before startup decides gets the request once startup holds it", async (t) => {
  const session = new LaunchSession();
  const fx = await fixture(t, { session, start: false });
  const startup = fx.rt.start();
  const asked = session.ask();
  ready(await startup);
  const text = await asked;
  assertEnvelope(text!, "request");
  session.started();
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  assert.equal(fx.state().lifecycle, "accepted");
  assert.equal(session.injections.length, 0);
});

test("#367: records that arrive while the first is held follow it through sendUserMessage", async (t) => {
  const session = new LaunchSession();
  const fx = await fixture(t, { session });
  const steer = await fx.send.steer(fx.firstRequest, "also this");
  await fx.rt.poll();
  assert.equal(session.injections.length, 0, "nothing passes the held request");
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", steer.id), false);

  await session.ask();
  await fx.w.clock.advanceAsync(STARTUP_MS - 1);
  await settle();
  assert.equal(session.injections.length, 0, "later records wait for the launch turn's run");
  session.started();
  await settleUntil(() => session.injections.length > 0);
  assert.ok(fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  assert.equal(session.injections.length, 1);
  assert.equal(session.injections[0]!.mode, "steer");
  assert.ok(session.injections[0]!.text.includes("also this"));
});

test("#367: a later request after the first settles goes through sendUserMessage", async (t) => {
  const session = new LaunchSession();
  const fx = await fixture(t, { session });
  await session.ask();
  session.started();
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  await fx.settle();
  assert.equal(fx.results().length, 1);
  const second = await fx.send.request("the next thing");
  await fx.rt.poll();
  assert.equal(session.injections.length, 1);
  assert.equal(session.injections[0]!.mode, "prompt");
  assert.ok(session.injections[0]!.text.includes("the next thing"));
  assert.equal(fx.state().activeRequestId, second);
});

test("#367: with nothing to deliver at startup, the host's ask resolves undefined", async (t) => {
  // A restart whose request is already running: the pass marks it and injects nothing.
  const session = new LaunchSession();
  const fx = await fixture(t, { session, start: false });
  fx.w.store.writeState(fx.mailbox, {
    ...fx.state(),
    lifecycle: "running",
    activeRequestId: fx.firstRequest,
    piSessionId: "child-session",
  });
  const startup = fx.rt.start();
  const asked = session.ask();
  ready(await startup);
  assert.equal(await asked, undefined);
  assert.equal(session.injections.length, 0);
  assert.equal(await session.ask(), undefined);
});

test("#367: a refused start answers the host with nothing", async (t) => {
  const session = new LaunchSession();
  const fx = await fixture(t, { session, start: false, noTerminal: true });
  const startup = fx.rt.start();
  const asked = session.ask();
  assert.equal((await startup).status, "failed");
  assert.equal(await asked, undefined);
});

test("#367: a held request the host never asks for is sent after launch.startupTimeoutMs", async (t) => {
  const session = new LaunchSession();
  const fx = await fixture(t, { session });
  await fx.w.clock.advanceAsync(STARTUP_MS - 1);
  assert.equal(session.injections.length, 0);
  await fx.w.clock.advanceAsync(1);
  await settleUntil(() => session.injections.length > 0);
  assert.equal(session.injections.length, 1);
  assert.equal(session.injections[0]!.mode, "prompt");
  assertEnvelope(session.injections[0]!.text, "request");
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  assert.equal(fx.state().lifecycle, "accepted");
  assert.equal(await session.ask(), undefined, "a late marker starts no second turn");
});

test("#367: a host waiting on a startup that hangs is answered after launch.startupTimeoutMs", async (t) => {
  const session = new LaunchSession();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const fx = await fixture(t, { session, start: false });
  const get = fx.w.hc.get.bind(fx.w.hc);
  fx.deps.hc = {
    get: async (...args: Parameters<typeof get>) => {
      await gate;
      return get(...args);
    },
  };
  const startup = fx.rt.start();
  let answer: string | undefined | null = null;
  void session.ask().then((text) => (answer = text));
  await fx.w.clock.advanceAsync(STARTUP_MS);
  await settle();
  assert.equal(answer, undefined);
  release();
  ready(await startup);
  assert.equal(session.injections.length, 1, "the request is sent as usual once startup ends");
});

test("#367: a stop while the request is held leaves it unmarked for the next start", async (t) => {
  const session = new LaunchSession();
  const fx = await fixture(t, { session });
  await fx.rt.stop();
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest), false);
  assert.equal(await session.ask(), undefined);
  assert.equal(session.injections.length, 0);
});

test("#367: a session that starts no launch turn gets the request through sendUserMessage", async (t) => {
  const session = new LaunchSession();
  session.accept = false;
  const fx = await fixture(t, { session });
  ready(fx.startup);
  assert.equal(session.injections.length, 1);
  assertEnvelope(session.injections[0]!.text, "request");
  assert.equal(fx.state().lifecycle, "accepted");
});

test("#367: a taken request whose run is never reported is sent again after launch.startupTimeoutMs", async (t) => {
  // pi refused its initial message (another run was still streaming): a redelivery, never a loss.
  const session = new LaunchSession();
  const fx = await fixture(t, { session });
  await fx.send.steer(fx.firstRequest, "also this");
  await session.ask();
  await fx.w.clock.advanceAsync(STARTUP_MS - 1);
  await settle();
  assert.equal(session.injections.length, 0);
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest), false);
  await fx.w.clock.advanceAsync(1);
  await settleUntil(() => session.injections.length > 1);
  assert.equal(session.injections[0]!.mode, "prompt");
  assertEnvelope(session.injections[0]!.text, "request");
  assert.equal(session.injections[1]!.mode, "steer");
  session.started(); // too late: ignored
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  assert.equal(session.injections.length, 2);
});

test("#367: a run that settles while the taken request has not started is not the assignment's", async (t) => {
  // Another extension's run got in between the take and pi's initial message.
  const session = new LaunchSession();
  const fx = await ownerFixture(t, session);
  await session.ask();
  session.idle = false;
  session.settle({ aborted: false, finalText: "another run" });
  session.idle = false;
  await fx.rt.whenIdle();
  assert.equal(fx.results().length, 0);
  assert.equal(fx.state().lifecycle, "starting");
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest), false);
  // pi then runs its initial message: that run is the assignment's.
  session.started();
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  await fx.settle({ aborted: false, finalText: "done" });
  assert.equal(fx.results().length, 1);
  assert.equal(session.injections.length, 0, "the request reached the session once");
});

test("#367: a host that declines while the request is held gets it sent with sendUserMessage", async (t) => {
  const session = new LaunchSession();
  const fx = await ownerFixture(t, session);
  session.idle = false; // another run started first
  session.decline();
  await fx.rt.poll();
  assert.equal(session.injections.length, 0, "a request waits for pi to be idle, as always");
  // That run settles; pi stays busy a moment (say, a queued message of its own).
  session.settle({ aborted: false, finalText: "another extension's run" });
  session.idle = false;
  await fx.rt.whenIdle();
  assert.equal(fx.results().length, 0, "that run's settle is not the assignment's result");
  assert.equal(fx.state().lifecycle, "starting");
  session.idle = true;
  await fx.rt.poll();
  await settleUntil(() => session.injections.length > 0);
  assert.equal(session.injections.length, 1);
  assertEnvelope(session.injections[0]!.text, "request");
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  assert.equal(await session.ask(), undefined, "the marker that follows starts nothing");
  assert.equal(session.injections.length, 1);
});

test("#367: a host that declines before startup holds anything leaves every record to sendUserMessage", async (t) => {
  const session = new LaunchSession();
  const fx = await fixture(t, { session, start: false });
  const startup = fx.rt.start();
  session.decline();
  ready(await startup);
  assert.equal(session.injections.length, 1);
  assertEnvelope(session.injections[0]!.text, "request");
});

test("#367: an interrupt continued at startup leaves the host no launch turn", async (t) => {
  // A restart whose interrupt is continued at once: the continuation is sent with sendUserMessage.
  const session = new LaunchSession();
  const fx = await fixture(t, { session, start: false });
  fx.w.store.writeState(fx.mailbox, {
    ...fx.state(),
    lifecycle: "running",
    activeRequestId: fx.firstRequest,
    piSessionId: "child-session",
  });
  await fx.send.interrupt(fx.firstRequest, "stop and summarise");
  const startup = fx.rt.start();
  const asked = session.ask();
  ready(await startup);
  assert.equal(await asked, undefined, "the host starts no turn of its own");
  assert.equal(session.injections.length, 1);
  assert.ok(session.injections[0]!.text.includes("stop and summarise"));
});

test("#367: a taken record whose state cannot be written does not hold the others", async (t) => {
  const session = new LaunchSession();
  const fx = await fixture(t, { session });
  await fx.send.steer(fx.firstRequest, "also this");
  fx.faults.writeState = 1000;
  await session.ask();
  session.started();
  await settle();
  fx.faults.writeState = 0;
  await fx.w.clock.advanceAsync(250);
  await settleUntil(() => session.injections.length > 0);
  assert.equal(session.injections[0]!.mode, "steer");
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  assert.equal(
    session.injections.filter((i) => i.text.includes("do the thing")).length,
    0,
    "the taken request is never sent again",
  );
});

test("#367: the launch turn's settle is the assignment's even while its state write is failing", async (t) => {
  const session = new LaunchSession();
  const fx = await ownerFixture(t, session);
  fx.faults.writeState = 1000;
  await session.ask();
  session.started();
  await settle();
  await fx.settle({ aborted: false, finalText: "done" });
  fx.faults.writeState = 0;
  for (let i = 0; i < 20 && fx.results().length === 0; i++) {
    await fx.w.clock.advanceAsync(250);
    await settle();
  }
  assert.equal(fx.results().length, 1);
  assert.equal(fx.results()[0]!.requestId, fx.firstRequest);
});

test("#367: a host that hands the taken text back gets the request sent with sendUserMessage", async (t) => {
  // A run started while the runtime answered: pi would refuse the initial message.
  const session = new LaunchSession();
  const fx = await ownerFixture(t, session);
  const text = await session.ask();
  assertEnvelope(text!, "request");
  session.idle = false;
  session.decline();
  session.started(); // a late report for the handed-back text is ignored
  session.idle = false;
  await fx.rt.poll();
  assert.equal(session.injections.length, 0, "a request waits for pi to be idle, as always");
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest), false);
  session.settle({ aborted: false, finalText: "another extension's run" });
  session.idle = false;
  await fx.rt.whenIdle();
  assert.equal(fx.results().length, 0, "that run's settle is not the assignment's result");
  session.idle = true;
  await fx.rt.poll();
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  assert.equal(session.injections.length, 1);
  assertEnvelope(session.injections[0]!.text, "request");
  assert.equal(fx.state().lifecycle, "accepted");
});

test("#367: a launch turn whose run starts slowly while pi is busy is not sent a second time", async (t) => {
  // pi compacts before the run (or a before_agent_start handler waits on a dialog) past the bound.
  const session = new LaunchSession();
  const fx = await fixture(t, { session });
  await session.ask();
  session.idle = false;
  await fx.w.clock.advanceAsync(STARTUP_MS * 3);
  await settle();
  assert.equal(session.injections.length, 0, "the wait is renewed while pi is busy");
  session.started();
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  assert.equal(session.injections.length, 0, "the request reached the session once");
  // A refused launch turn: pi idle once the bound has passed since the last renewal.
  const other = new LaunchSession();
  const fy = await fixture(t, { session: other });
  await other.ask();
  other.idle = false;
  await fy.w.clock.advanceAsync(STARTUP_MS);
  await settle();
  other.idle = true;
  await fy.w.clock.advanceAsync(STARTUP_MS - 1);
  await settle();
  assert.equal(other.injections.length, 0);
  await fy.w.clock.advanceAsync(1);
  await settleUntil(() => other.injections.length > 0);
  assertEnvelope(other.injections[0]!.text, "request");
});

test("#367: once the launch turn's run started, the slot no longer holds deliveries back", async (t) => {
  const session = new LaunchSession();
  const fx = await fixture(t, { session });
  await session.ask();
  session.started();
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  await fx.send.steer(fx.firstRequest, "first");
  await fx.send.steer(fx.firstRequest, "second");
  await fx.rt.poll();
  assert.deepEqual(
    session.injections.map((i) => i.mode),
    ["steer", "steer"],
    "both in one pass",
  );
});

test("#472: missing piTools are reported once, when there is an assignment to carry them", async (t) => {
  const fx = await fixture(t, { start: false });
  const sent = () => fx.w.store.list(fx.mailbox, ["ownerMessage"]).length;
  await fx.rt.reportMissingTools(["no_such"]);
  assert.equal(sent(), 0, "not started: nothing sent");
  ready(await fx.rt.start());
  await settleUntil(() => fx.state().activeRequestId !== undefined);
  await fx.rt.reportMissingTools([]);
  assert.equal(sent(), 0);
  await Promise.all([fx.rt.reportMissingTools(["no_such"]), fx.rt.reportMissingTools(["no_such"])]);
  await fx.rt.reportMissingTools(["no_such"]);
  assert.equal(sent(), 1);
});
