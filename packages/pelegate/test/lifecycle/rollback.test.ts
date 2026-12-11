// Scenario 7: a startup timeout or an abort during delegate rolls back completely and tells the
// owner nothing but the tool error; a failed resume restores the earlier state.

import assert from "node:assert/strict";
import test from "node:test";
import { expectFailure, expectOk, lifecycleWorld } from "../support/lifecycle-world.ts";

test("startup timeout: no terminal, no mailbox, no spurious result for the owner", async (t) => {
  const world = lifecycleWorld(t, { childMode: "silent" });
  await world.startOwner();
  const outcome = await world.drive(
    world.owner.delegation.delegate({ definition: "scout", task: "job", label: "slow" }),
  );
  expectFailure(outcome, "startup_timeout");
  await world.flush(8);
  assert.deepEqual(await world.knownTerminals(), [], "no terminal left in hc");
  assert.deepEqual(world.w.store.scan(world.w.identity.scopeId).entries, [], "no mailbox");
  assert.deepEqual(
    world.seen().map((n) => n.content),
    [],
    "the owner sees the tool error only",
  );
});

test("abort during the startup wait: rolled back, nothing reaches the owner", async (t) => {
  const world = lifecycleWorld(t, { childMode: "silent" });
  await world.startOwner();
  const abort = new AbortController();
  const pending = world.owner.delegation.delegate(
    { definition: "scout", task: "job", label: "slow" },
    abort.signal,
  );
  await world.settle();
  abort.abort();
  expectFailure(await world.drive(pending), "aborted");
  await world.flush(8);
  assert.deepEqual(await world.knownTerminals(), []);
  assert.deepEqual(world.w.store.scan(world.w.identity.scopeId).entries, []);
  assert.deepEqual(world.seen(), []);
});

test("a resume that times out restores the previous state and adds no result", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  const first = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "one" })),
  );
  const child = world.child("scout");
  await child.startup;
  await child.finish("first answer");
  await world.flush();
  assert.equal(world.w.hc.peek(first.terminalId), undefined, "close on result removed it");
  await world.flush(6);
  assert.equal(world.seen().length, 1);
  const mailbox = child.mailbox;
  const before = world.w.store.readState(mailbox)!;
  const resultsBefore = world.w.store.list(mailbox, ["result"]).length;
  const requestsBefore = world.w.store.list(mailbox, ["request"]).length;

  world.childMode = "silent";
  const outcome = await world.drive(
    world.owner.delegation.resume({ session: "result:scout#1", task: "two" }),
  );
  expectFailure(outcome, "startup_timeout");
  await world.flush(8);
  assert.deepEqual(world.w.store.readState(mailbox), before, "state restored");
  assert.equal(world.w.store.list(mailbox, ["request"]).length, requestsBefore);
  assert.equal(
    world.w.store.list(mailbox, ["result"]).length,
    resultsBefore,
    "no synthetic result",
  );
  assert.equal(world.seen().length, 1, "the owner heard nothing new");
  const live = await world.liveTerminals();
  assert.deepEqual(live, [], "the resumed terminal was removed");
});
