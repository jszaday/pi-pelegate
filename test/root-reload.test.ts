// /reload safety of both composition roots (amendments F4, R1): session_shutdown stops everything
// a session started (timers, mailbox watchers' polls, hc subscriptions and connections, pi
// handlers, the widget, the peer labels and inbox watch), the per-runtime guard is released, and the next session_start (same
// runtime or a reloaded one) registers the tools again.

import assert from "node:assert/strict";
import test from "node:test";
import { DOUBLE_LOAD_MESSAGE } from "../src/runtime/owner-root.ts";
import { install } from "../src/index.ts";
import { FakePiHost } from "./support/fake-pi.ts";
import { CapturingLogger } from "./support/service-harness.ts";
import { rootWorld, type RootProcess, type RootWorld } from "./support/root-world.ts";

/** Handlers the factory registers (session_start, session_shutdown); scripted sessions add none. */
const FACTORY_HANDLERS = 2;

function assertStopped(world: RootWorld, proc: RootProcess, what: string): void {
  assert.ok(proc.views.length > 0, `${what}: an hc connection was opened`);
  for (const view of proc.views) {
    assert.equal(view.closed, true, `${what}: hc connection closed`);
    assert.equal(view.openSubscriptions, 0, `${what}: no hc subscription left`);
  }
  assert.equal(proc.pi.handlerCount(), FACTORY_HANDLERS, `${what}: only the factory handlers stay`);
  assert.equal(proc.pi.widgets.size, 0, `${what}: widget removed`);
  assert.equal(proc.session?.disposed ?? true, true, `${what}: child session disposed`);
}

test("owner root: two reloads leak nothing and register the tools again", async (t) => {
  const world = rootWorld(t);
  let owner = await world.startOwner();
  const tools = [...owner.pi.tools.keys()];
  assert.ok(tools.includes("delegate_agent"));
  assert.ok(owner.pi.widgets.has("pelegate"), "widget shown");
  assert.ok(owner.pi.commands.has("pelegate"));
  assert.ok(world.clock.pending > 0, "the session runs timers (a check that can fail)");
  const peerLabel = () => world.hc.peek(owner.terminal)?.labels["pelegate.peer"];
  assert.equal(peerLabel(), owner.sessionId, "peers labelled the owner's terminal");
  for (let round = 1; round <= 2; round++) {
    const old = owner;
    owner = await world.reload(old);
    assertStopped(world, old, `reload ${round}`);
    assert.deepEqual([...owner.pi.tools.keys()], tools, `reload ${round}: tools registered again`);
    assert.deepEqual(owner.pi.notifications, [], `reload ${round}: no double-load notice`);
    assert.equal(peerLabel(), owner.sessionId, `reload ${round}: peers started again`);
  }
  // A restart on the same runtime (no new factory call) re-registers too.
  const before = owner.pi.registrations.length;
  await owner.pi.shutdown();
  assertStopped(world, owner, "same-runtime restart");
  await owner.pi.start();
  await world.settle();
  assert.equal(owner.pi.registrations.length, before + tools.length);
  await owner.pi.shutdown();
  assert.equal(world.clock.pending, 0, "no timer or mailbox poll left running");
  await owner.pi.shutdown(); // idempotent
  assert.equal(peerLabel(), undefined, "peers removed their labels on shutdown");
});

test("child root: reloading a child mid-assignment leaks nothing and re-registers", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", { agents: ["poet"] });
  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "hold" }),
  );
  assert.equal(out.isError, false, out.text);
  let child = world.child("relay");
  const tools = [...child.pi.tools.keys()];
  assert.ok(tools.includes("await_owner") && tools.includes("delegate_agent"), String(tools));
  for (let round = 1; round <= 2; round++) {
    const old = child;
    child = await world.reload(old);
    await world.until(() => child.pi.tools.size > 0);
    assertStopped(world, old, `child reload ${round}`);
    assert.deepEqual([...child.pi.tools.keys()], tools, `child reload ${round}: tools again`);
  }
  await world.shutdownAll();
  for (const p of world.processes) assertStopped(world, p, p.label ?? "owner");
  assert.equal(world.clock.pending, 0, "no timer or mailbox poll left running in any root");
  assert.deepEqual(world.failures, []);
});

test("a second copy in the same runtime stays inactive and says so", async (t) => {
  const world = rootWorld(t);
  const pi = new FakePiHost({ sessionId: "dup", cwd: world.workDir });
  const deps = world.deps({ PATH: "/usr/bin" }, [], new CapturingLogger(), []);
  delete deps.logger; // the production (alerting) logger
  install(pi, deps);
  install(pi, deps);
  await pi.start();
  assert.equal(pi.registrations.filter((n) => n === "delegate_agent").length, 1);
  assert.deepEqual(
    pi.notifications.map((n) => n.text),
    [DOUBLE_LOAD_MESSAGE],
  );
  await pi.shutdown();
  assert.equal(world.clock.pending, 0);
});
