// What both composition roots hand to the owner side they build, and what they say when it fails.

import assert from "node:assert/strict";
import test from "node:test";
import { RecoveryService } from "@jszaday/pelegate/services/recovery";
import { fakeProcesses } from "@jszaday/pelegate/testing/fake-processes";
import { rootWorld, type RootProcess } from "./support/root-world.ts";

test("stopping an agent lets its process shut down by itself, from the owner and from a child", async (t) => {
  const world = rootWorld(t);
  const signalled = fakeProcesses(t, world.hc);
  world.writeDefinition("relay", { agents: ["relay"] });
  const owner = await world.startOwner();
  const delegate = (from: RootProcess, label: string) =>
    world.drive(from.pi.callTool("delegate_agent", { definition: "relay", task: "go", label }));
  await delegate(owner, "mid");
  const mid = world.child("mid");
  await delegate(mid, "leaf");
  const leaf = world.child("leaf");
  for (const [from, target] of [
    [mid, leaf],
    [owner, mid],
  ] as const) {
    const out = await world.drive(from.pi.callTool("stop_agent", { agent: target.label }));
    assert.equal(out.isError, false, out.text);
  }
  assert.deepEqual(signalled, [leaf.terminal, mid.terminal]);
  assert.deepEqual(world.hc.callsTo("terminal.kill"), [], "nothing was left to kill");
});

test("background services that cannot start are reported in the session they belong to", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", { agents: ["relay"] });
  const recover = t.mock.method(RecoveryService.prototype, "recover", async () => {
    throw new Error("the state directory is gone");
  });
  const errors = (process: RootProcess) =>
    process.pi.notifications.filter((n) => n.level === "error").map((n) => n.text);
  const owner = await world.startOwner();
  assert.equal(recover.mock.callCount(), 1);
  assert.equal(errors(owner).length, 1);
  assert.match(errors(owner)[0]!, /the state directory is gone.*\/reload/);

  await world.drive(owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }));
  const child = world.child("relay");
  await world.until(() => recover.mock.callCount() === 2);
  await world.settle();
  assert.equal(errors(child).length, 1);
  assert.match(errors(child)[0]!, /the state directory is gone.*[Aa]sk the owner/);
});
