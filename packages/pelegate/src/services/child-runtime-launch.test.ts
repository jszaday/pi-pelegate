// The launch turn (#367): the first record goes to the host's own first turn, later ones through
// sendUserMessage.
import assert from "node:assert/strict";
import test from "node:test";
import { ScriptedChildSession } from "../../test/support/service-harness.ts";
import { settle, settleUntil } from "../../test/support/status-world.ts";
import { assertEnvelope, fixture, ready } from "../../test/support/child-runtime-fixture.ts";

/** A session whose host starts the first turn itself and asks the runtime for its text. */
class LaunchSession extends ScriptedChildSession {
  accept = true;
  registrations = 0;
  provider: (() => Promise<string | undefined>) | undefined;
  onLaunchTurn(provider: () => Promise<string | undefined>): boolean {
    this.registrations += 1;
    if (!this.accept) return false;
    this.provider = provider;
    return true;
  }
  /** What pi's `input` handler does when the launch marker arrives. */
  ask(): Promise<string | undefined> {
    assert.ok(this.provider, "the runtime registered for the launch turn");
    return this.provider();
  }
}

const RETRY_MS = 250; // the default mailbox.childRetryMs
const STARTUP_MS = 300000; // the default launch.startupTimeoutMs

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
  session.idle = false; // the launch turn started
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  await settle();
  assert.equal(session.injections.length, 0, "later records wait one retry delay after the take");
  await fx.w.clock.advanceAsync(RETRY_MS);
  await settleUntil(() => session.injections.length > 0);
  assert.equal(session.injections.length, 1);
  assert.equal(session.injections[0]!.mode, "steer");
  assert.ok(session.injections[0]!.text.includes("also this"));
});

test("#367: a later request after the first settles goes through sendUserMessage", async (t) => {
  const session = new LaunchSession();
  const fx = await fixture(t, { session });
  await session.ask();
  await settleUntil(() => fx.w.store.isProcessed(fx.mailbox, "child", fx.firstRequest));
  await fx.w.clock.advanceAsync(RETRY_MS);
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
