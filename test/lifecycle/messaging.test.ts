// Scenario 2: steer while working, interrupt, await_owner then reply_agent, notify_owner.

import assert from "node:assert/strict";
import test from "node:test";
import { expectOk, lifecycleWorld } from "../support/lifecycle-world.ts";

async function launched(t: Parameters<typeof lifecycleWorld>[0]) {
  const world = lifecycleWorld(t);
  await world.startOwner();
  const delegated = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "job one" })),
  );
  const child = world.child("scout");
  await child.startup;
  await world.flush();
  return { world, delegated, child };
}

test("steer while the child works is injected once, as a steer, wrapped in the owner envelope", async (t) => {
  const { world, child } = await launched(t);
  const receipt = expectOk(
    await world.owner.messaging.steer({ agent: "scout", message: "also check tests" }),
  );
  await world.flush();
  await world.flush();
  const steers = child.session.injections.filter((i) => i.text.includes("also check tests"));
  assert.equal(steers.length, 1, JSON.stringify(child.session.injections));
  assert.match(steers[0]!.text, /<pelegate from="owner" kind="steer">/);
  assert.equal(steers[0]!.mode, "steer");
  assert.ok(receipt.recordId);
  await world.flush(6);
  assert.equal(
    child.session.injections.filter((i) => i.text.includes("also check tests")).length,
    1,
    "no second injection",
  );
});

test("interrupt: hc interrupt plus the record; the continuation is injected once", async (t) => {
  const { world, child } = await launched(t);
  const before = child.session.injections.length;
  const receipt = expectOk(
    await world.owner.messaging.interrupt({ agent: "scout", message: "stop, new direction" }),
  );
  assert.equal(receipt.hc?.outcome, "stopped");
  assert.equal(world.w.hc.callsTo("terminal.interrupt").length, 1);
  await world.flush();
  await world.flush();
  assert.equal(child.session.aborts >= 1, true, "the child aborted its run");
  child.session.settle({ aborted: true });
  await child.runtime.whenIdle();
  await world.flush();
  await world.flush();
  const injected = child.session.injections
    .slice(before)
    .filter((i) => i.text.includes("stop, new direction"));
  assert.equal(injected.length, 1, JSON.stringify(child.session.injections.slice(before)));
  await world.flush(6);
  assert.equal(
    child.session.injections.slice(before).filter((i) => i.text.includes("stop, new direction"))
      .length,
    1,
  );
});

test("await_owner reaches the owner once; reply_agent reaches the child once", async (t) => {
  const { world, child } = await launched(t);
  const ask = expectOk(await child.runtime.awaitOwner({ text: "which branch?" }));
  await world.flush();
  const asks = world.seenOf("ask");
  assert.equal(asks.length, 1);
  assert.match(asks[0]!.content, /which branch\?/);
  assert.match(asks[0]!.content, new RegExp(ask.askId));
  await world.flush(6);
  assert.equal(world.seenOf("ask").length, 1, "delivered exactly once");
  // pi ends the turn after await_owner; a reply is injected only into an idle session.
  await child.finish("waiting for the owner");
  await world.flush();
  assert.equal(world.seenOf("result").length, 0, "an ask in flight is not a result");
  expectOk(await world.owner.messaging.reply({ agent: "scout", message: "use main" }));
  await world.flush();
  await world.flush();
  const replies = child.session.injections.filter((i) => i.text.includes("use main"));
  assert.equal(replies.length, 1);
  assert.match(replies[0]!.text, /<pelegate from="owner" kind="reply">/);
  assert.equal(world.w.store.readState(child.mailbox)!.pendingAskId, undefined);
});

test("notify_owner reaches the owner once and needs no reply", async (t) => {
  const { world, child } = await launched(t);
  expectOk(await child.runtime.notifyOwner({ text: "halfway there" }));
  await world.flush();
  await world.flush(6);
  const notes = world.seenOf("ownerMessage");
  assert.equal(notes.length, 1);
  assert.match(notes[0]!.content, /halfway there/);
  assert.equal(world.seen().length, 1);
});
