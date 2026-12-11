// Faults stream: close on result (default on) reaps a child once its result is delivered. For a
// crashed child that result is the synthetic failure, and the close must not stamp the stop fence
// on it: the widget reads an exited agent as done only when a stop marked it (04ebb07), so a
// fenced crash would read done instead of lost.

import assert from "node:assert/strict";
import test from "node:test";
import { expectOk, lifecycleWorld, type LifecycleWorld } from "../support/lifecycle-world.ts";
import { settingsWith } from "../support/store-fixtures.ts";

// Default settings except that the finished row is kept visible for the assertions.
const visible = () => settingsWith({ ui: { showFinishedAgents: true } });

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

test("crash mid-turn, then closed on result (defaults): lifecycle exited, no stop fence, widget shows lost", async (t) => {
  const world = lifecycleWorld(t, { settings: visible() });
  const { out, child } = await delegated(world);
  world.w.hc.exit(out.terminalId, { exit_code: 139, reason: "exited" });
  await world.flush(10);
  assert.deepEqual(await world.knownTerminals(), [], "close on result removed the pane");
  const state = world.w.store.readState(child.mailbox)!;
  assert.equal(state.lifecycle, "exited");
  assert.equal(state.stoppingAt, undefined, "a crash is not a stop: no fence");
  assert.equal(world.owner.status.snapshot().agents[0]!.state, "lost");
});

test("normal completion, then closed on result: still reads done", async (t) => {
  const world = lifecycleWorld(t, { settings: visible() });
  const { child } = await delegated(world);
  await child.finish("all good");
  await world.flush(10);
  assert.deepEqual(await world.knownTerminals(), [], "close on result removed the pane");
  assert.equal(world.w.store.readState(child.mailbox)!.lifecycle, "settled");
  assert.equal(world.owner.status.snapshot().agents[0]!.state, "done");
});
