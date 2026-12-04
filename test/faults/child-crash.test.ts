// Faults stream: the child process or its pane dies during a delegation. Sources: FM-15/16/31/48
// (false success, silent exit), pi-herdsman docs/concepts/lifecycle.md (an assignment whose
// execution is gone before a durable result is `lost`; the mailbox stays the durable owner and
// physical disappearance is not completion). pelegate adopts it as: a dead terminal with no result
// becomes one synthetic `exited` result and the state `exited`; the finished terminal stays known
// to hc (retained) until the owner stops or removes it.

import assert from "node:assert/strict";
import test from "node:test";
import { expectOk, lifecycleWorld, type LifecycleWorld } from "../support/lifecycle-world.ts";
import { settingsWith } from "../support/store-fixtures.ts";
import { crashSide } from "./support/crash-owner.ts";

async function delegated(world: LifecycleWorld) {
  await world.startOwner();
  const out = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "risky" })),
  );
  const child = world.child("scout");
  await child.startup;
  await world.flush();
  return { out, child };
}

function results(world: LifecycleWorld, mailbox: string) {
  return world.w.store.list(mailbox, ["result"]).map((r) => r.record);
}

test("child exits mid-turn with code 0 and no result: reported as exited, never as success (FM-15/16/48)", async (t) => {
  const world = lifecycleWorld(t);
  const { out, child } = await delegated(world);
  assert.equal(child.session.isIdle(), false, "mid-turn");
  world.w.hc.setReadText(out.terminalId, "tool call 3 of 9 ...");
  world.w.hc.exit(out.terminalId, { exit_code: 0, reason: "exited" });
  await world.flush(8);

  const notices = world.seenOf("result");
  assert.equal(notices.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.equal(notices[0]!.details?.outcome, "exited");
  assert.doesNotMatch(notices[0]!.details?.outcome as string, /completed|success/);
  assert.match(notices[0]!.content, /exited before it reported a result/, "names the cause");
  assert.match(notices[0]!.content, /exit code 0/);
  assert.match(notices[0]!.content, /tool call 3 of 9/, "keeps the last screen");
  assert.match(notices[0]!.content, /resume_agent|inspect_agent/, "names the action");
  const state = world.w.store.readState(child.mailbox)!;
  assert.equal(state.lifecycle, "exited");
  assert.equal(state.activeRequestId, undefined);
  assert.equal(state.completedRequestId, out.requestId, "the request is answered, by the failure");
  const [only] = results(world, child.mailbox);
  assert.equal(only!.kind === "result" && only!.outcome, "exited");
  await world.flush(10);
  assert.equal(world.seen().length, 1, "exactly one notice");
});

test("child killed by a signal mid-turn: the signal is in the failure text", async (t) => {
  const world = lifecycleWorld(t);
  const { out, child } = await delegated(world);
  await world.w.hc.kill(out.terminalId);
  await world.flush(8);
  const notices = world.seenOf("result");
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.details?.outcome, "exited");
  assert.match(notices[0]!.content, /reason killed/);
  assert.match(notices[0]!.content, /signal 1/);
  assert.equal(world.w.store.readState(child.mailbox)!.lifecycle, "exited");
});

test("retained pane (closeOnResult off): a crashed child's finished terminal stays known to hc and shows as finished, not live", async (t) => {
  const world = lifecycleWorld(t, {
    settings: settingsWith({
      delegation: { closeOnResult: false },
      ui: { showFinishedAgents: true },
    }),
  });
  const { out, child } = await delegated(world);
  world.w.hc.exit(out.terminalId, { exit_code: 139, reason: "exited" });
  await world.flush(8);
  const known = await world.knownTerminals();
  assert.equal(known.length, 1, "the pane is retained for inspection");
  assert.equal(known[0]!.state, "finished");
  assert.deepEqual(await world.liveTerminals(), []);
  const listing = expectOk(
    await world.owner.inspection.listAgents(undefined, { includeFinished: true }),
  );
  assert.equal(listing.agents.length, 1);
  assert.equal(listing.agents[0]!.lifecycle, "exited");
  assert.equal(listing.agents[0]!.liveness, "finished");
  // herdsman lifecycle.md: execution proven gone before a durable result resolves it is `lost`.
  assert.equal(world.owner.status.snapshot().agents[0]!.state, "lost");
  // The mailbox, not the pane, is the durable record: it still holds the result.
  assert.equal(results(world, child.mailbox).length, 1);
});

test("crashed child with closeOnResult on (default): the finished pane is removed once its failure result is delivered", async (t) => {
  const world = lifecycleWorld(t, { settings: settingsWith({ ui: { showFinishedAgents: true } }) });
  const { out, child } = await delegated(world);
  world.w.hc.exit(out.terminalId, { exit_code: 139, reason: "exited" });
  await world.flush(8);
  assert.deepEqual(await world.knownTerminals(), [], "no pane left behind");
  assert.deepEqual(await world.liveTerminals(), []);
  assert.equal(results(world, child.mailbox).length, 1, "the mailbox keeps the result");
  assert.equal(
    world.seenOf("result").length,
    1,
    "the failure was delivered once, before the close",
  );
});

test("child pane removed mid-turn (hc no longer lists it): reported as gone, one failure result", async (t) => {
  const world = lifecycleWorld(t);
  const { out, child } = await delegated(world);
  // The owner is down while the pane is closed and removed, so only recovery can notice.
  await crashSide(world.owner);
  await world.w.hc.kill(out.terminalId);
  await world.w.hc.rm(out.terminalId);
  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(8);
  const notices = world.seenOf("result");
  assert.equal(notices.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.equal(notices[0]!.details?.outcome, "exited");
  assert.match(notices[0]!.content, /no longer lists the terminal/);
  assert.equal(world.w.store.readState(child.mailbox)!.lifecycle, "exited");
  assert.equal(results(world, child.mailbox).length, 1);
  await world.flush(10);
  assert.equal(world.seenOf("result").length, 1);
});

test("child dies while waiting for the owner's answer: the ask is cleared and one failure result arrives", async (t) => {
  const world = lifecycleWorld(t);
  const { out, child } = await delegated(world);
  const asked = world.w.clock.now();
  const waiting = child.runtime.awaitOwner({ text: "which branch?" });
  waiting.catch(() => undefined);
  await world.flush(4);
  assert.equal(world.seenOf("ask").length, 1);
  assert.equal(world.w.store.readState(child.mailbox)!.lifecycle, "awaiting-owner");
  world.w.hc.exit(out.terminalId, { exit_code: 1, reason: "exited" });
  await world.flush(8);
  assert.ok(world.w.clock.now() >= asked);
  const state = world.w.store.readState(child.mailbox)!;
  assert.equal(state.lifecycle, "exited");
  assert.equal(state.pendingAskId, undefined, "no ask is left open");
  assert.equal(world.seenOf("result").length, 1);
  assert.equal(world.seenOf("result")[0]!.details?.outcome, "exited");
});

test("a repeated finished event and a missed-event resync still yield one failure result", async (t) => {
  const world = lifecycleWorld(t);
  const { out, child } = await delegated(world);
  world.w.hc.exit(out.terminalId, { exit_code: 2, reason: "exited" });
  world.w.hc.emit({ type: "finished", terminal: out.terminalId, data: {} });
  world.w.hc.injectMissed();
  await world.flush(8);
  world.w.hc.injectMissed();
  await world.flush(8);
  assert.equal(world.seenOf("result").length, 1);
  assert.equal(results(world, child.mailbox).length, 1);
});

test("child run that ends in an error is an error result, not a success (FM-16)", async (t) => {
  const world = lifecycleWorld(t);
  const { child } = await delegated(world);
  await child.finish("partial answer before the failure", { error: "provider overloaded" });
  await world.flush(8);
  const notices = world.seenOf("result");
  assert.equal(notices.length, 1);
  assert.notEqual(notices[0]!.details?.outcome, "completed", JSON.stringify(notices[0]!.details));
  assert.match(notices[0]!.content, /provider overloaded/);
});

test("child result delivered, then closed by close on result: result delivered once, outcome completed, no synthetic failure", async (t) => {
  const world = lifecycleWorld(t);
  const { out, child } = await delegated(world);
  await child.finish("all good");
  await world.flush(6);
  assert.equal(world.seenOf("result").length, 1);
  // Close on result removes the finished terminal itself: there is no pane left to crash.
  assert.deepEqual(await world.knownTerminals(), [], "the pane was closed after the result");
  await world.flush(10);
  const notices = world.seenOf("result");
  assert.equal(notices.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.equal(notices[0]!.details?.outcome, "completed");
  assert.match(notices[0]!.content, /all good/);
  assert.equal(results(world, child.mailbox).length, 1, "no synthetic result added");
  assert.equal(world.w.store.readState(child.mailbox)!.completedRequestId, out.requestId);
  assert.deepEqual(world.w.logger.at("error"), []);
});

const keepPane = () =>
  settingsWith({ delegation: { closeOnResult: false }, ui: { showFinishedAgents: true } });

test("child crashes after writing its result (pane kept): result delivered once, outcome completed, no synthetic failure", async (t) => {
  const world = lifecycleWorld(t, { settings: keepPane() });
  const { out, child } = await delegated(world);
  await child.finish("all good");
  await world.flush(6);
  assert.equal(world.seenOf("result").length, 1);
  world.w.hc.exit(out.terminalId, { exit_code: 139, reason: "exited" });
  await world.flush(10);
  const notices = world.seenOf("result");
  assert.equal(notices.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.equal(notices[0]!.details?.outcome, "completed");
  assert.equal(results(world, child.mailbox).length, 1, "no synthetic result added");
  assert.equal(world.w.store.readState(child.mailbox)!.completedRequestId, out.requestId);
  assert.deepEqual(world.w.logger.at("error"), []);
});

// The result is safe; the pane dying afterwards must not rewrite the finished assignment as
// `exited` (the widget would show it as `lost`, as if the work had failed).
test("child pane dies after its result: state stays settled, widget shows done, not lost", async (t) => {
  const world = lifecycleWorld(t, { settings: keepPane() });
  const { out, child } = await delegated(world);
  await child.finish("all good");
  await world.flush(6);
  world.w.hc.exit(out.terminalId, { exit_code: 139, reason: "exited" });
  await world.flush(10);
  assert.equal(world.w.store.readState(child.mailbox)!.lifecycle, "settled");
  assert.equal(world.owner.status.snapshot().agents[0]!.state, "done");
  assert.equal(world.seenOf("result").length, 1, "no failure notice for finished work");
});

test("child crashes after writing its result while the owner is down: restart delivers it once, outcome completed", async (t) => {
  const world = lifecycleWorld(t);
  const { out, child } = await delegated(world);
  await crashSide(world.owner);
  await child.finish("finished then died");
  world.w.hc.exit(out.terminalId, { exit_code: 137, reason: "exited" });
  await world.flush(4);
  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(10);
  const notices = world.seenOf("result");
  assert.equal(notices.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.equal(notices[0]!.details?.outcome, "completed");
  assert.equal(results(world, child.mailbox).length, 1);
  assert.equal(world.seenOf("result").length, 1);
});

// Same cause as above, on the recovery path: the owner must not be told a finished agent "was
// found no longer running and marked exited".
test("restart after the pane died post-result: no recovery notice for finished work", async (t) => {
  const world = lifecycleWorld(t, { settings: keepPane() });
  const { out, child } = await delegated(world);
  await crashSide(world.owner);
  await child.finish("finished then died");
  world.w.hc.exit(out.terminalId, { exit_code: 137, reason: "exited" });
  await world.flush(4);
  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(10);
  const notices = world.seenOf("result");
  assert.equal(notices.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.equal(notices[0]!.details?.outcome, "completed");
  assert.equal(results(world, child.mailbox).length, 1);
  assert.deepEqual(
    world.seen().map((n) => n.kind),
    ["result"],
    "no failure or recovery notice for finished work",
  );
});
