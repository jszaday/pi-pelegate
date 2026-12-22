// The child root's safeguards, each of which lives in a service with its own tests and does nothing
// unless child-root.ts connects it: the production session adapter with its launch marker (#367), the
// retirement gate on delegation (#51), the depth read from the launch record (R19) and the model check
// (D5).

import assert from "node:assert/strict";
import test from "node:test";
import { PI_LAUNCH_MARKER } from "@jszaday/pelegate/core/launch-args";
import { rootWorld } from "./support/root-world.ts";

test("a child on the production session adapter takes its request as pi's first turn, and may not delegate once its context is retired", async (t) => {
  const world = rootWorld(t);
  world.productionSessions = true;
  world.writeDefinition("relay", { agents: ["poet"] });
  world.writeDefinition("poet", {});
  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "find a haiku" }),
  );
  assert.equal(out.isError, false, out.text);

  // pi submits the marker from argv as its first message; the adapter answers with the request.
  const { pi } = world.child("relay");
  const input = { source: "interactive", text: PI_LAUNCH_MARKER };
  const first = (await world.drive(pi.emit("input", input))) as { action: string; text: string };
  assert.equal(first.action, "transform", "the marker never reaches the model");
  assert.match(first.text, /find a haiku/);
  await pi.emit("before_agent_start", { messageType: "user", prompt: first.text });
  await pi.emit("agent_start");
  await world.settle();
  assert.deepEqual(pi.userMessages, [], "the request is not sent a second time");

  const delegate = (label: string) =>
    world.drive(pi.callTool("delegate_agent", { definition: "poet", task: "go", label }));
  const before = await delegate("early");
  assert.equal(before.isError, false, `control: allowed before retirement: ${before.text}`);
  const compact = { reason: "threshold", willRetry: false };
  assert.deepEqual(await pi.emit("session_before_compact", compact), { cancel: true });
  const after = await delegate("late");
  assert.equal(after.isError, true, "a retired child starts no agents");
  assert.match(after.text, /retired after context pressure/);
  assert.ok(!world.processes.some((p) => p.label === "late"));
});

test("a child's owner tools follow the depth in its launch record, not PELEGATE_DEPTH", async (t) => {
  const world = rootWorld(t);
  world.writeSettings({ delegation: { maxAgentDepth: 2 } });
  world.writeDefinition("relay", { agents: ["relay"] });
  const owner = await world.startOwner();
  await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "go", label: "mid" }),
  );
  const mid = world.child("mid");
  assert.ok(mid.pi.tools.has("delegate_agent"), "control: depth 1 of 2 may delegate");

  // The next child is at the limit, but its environment claims depth 1.
  const run = world.hc.run;
  world.hc.run = (params, signal) =>
    run({ ...params, env: { ...params.env, PELEGATE_DEPTH: "1" } }, signal);
  const out = await world.drive(
    mid.pi.callTool("delegate_agent", { definition: "relay", task: "go", label: "leaf" }),
  );
  assert.equal(out.isError, true, "the disagreement also refuses the start");
  const leaf = world.child("leaf");
  assert.equal(leaf.env.PELEGATE_DEPTH, "1");
  assert.ok(leaf.pi.tools.has("notify_owner"), "control: its child tools were registered");
  assert.ok(!leaf.pi.tools.has("delegate_agent"), "a child at the limit has no owner tools");
});

test("a child that pi started on another model takes no request and says so on both sides", async (t) => {
  const world = rootWorld(t);
  world.writeDefinition("relay", {});
  world.beforeStart = (process) => {
    if (process.session) process.session.modelInfo = { id: "test/cheaper" };
  };
  let injected = 0;
  world.script = () => void (injected += 1);
  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "relay", task: "go" }),
  );
  assert.equal(out.isError, true, "the owner's call fails");
  assert.match(out.text, /test\/model.*test\/cheaper/);
  assert.equal(injected, 0, "nothing ran on the wrong model");
  const shown = world.child("relay").pi.notifications.filter((n) => n.level === "error");
  assert.equal(shown.length, 1, "the child's own terminal shows why it is idle");
  assert.match(shown[0]!.text, /test\/model.*test\/cheaper/);
});
