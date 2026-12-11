import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULTS } from "../settings/schema.ts";
import { checkCapacity, checkScopeCapacity, countLiveChildren, occupiesSlot } from "./capacity.ts";
import { canDelegate, checkDepth, checkDepthConsistency, childDepth } from "./depth.ts";

const depthOf = (maxAgentDepth: number) => ({ ...DEFAULTS.delegation, maxAgentDepth });

test("depth: a session at the limit cannot delegate; below it can", () => {
  // Oracle: herdsman max-agent-depth.test.ts, `childAgentDepth(scope) > maxAgentDepth` refuses.
  assert.equal(canDelegate(0, depthOf(1)), true);
  assert.equal(canDelegate(1, depthOf(1)), false);
  assert.equal(canDelegate(0, depthOf(0)), false, "maxAgentDepth 0 disables delegation");
  assert.equal(childDepth(2), 3);
  assert.deepEqual(checkDepth(1, depthOf(2)), { ok: true, value: 2 });
});

test("depth: the refusal names the cause, the action and the numbers", () => {
  const result = checkDepth(2, depthOf(2));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.code, "depth_exceeded");
  assert.match(result.error.message, /depth 2.*maxAgentDepth is 2/);
  assert.match(result.error.action, /raise delegation\.maxAgentDepth/);
  assert.deepEqual(result.error.detail, { depth: 2, limit: 2 });
});

test("depth: a mismatch between told and recorded depth is refused", () => {
  assert.deepEqual(checkDepthConsistency(1, 1), { ok: true, value: 1 });
  const result = checkDepthConsistency(0, 2);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.code, "invalid_request");
  assert.match(result.error.message, /depth 0.*depth 2.*authoritative/);
  assert.match(result.error.action, /Restart it from its owner/);
});

const agent = (
  label: string,
  lifecycle: "starting" | "running" | "awaiting-owner" | "settled" | "exited",
  liveness: "live" | "finished" | "removed" | "unknown",
) => ({ label, lifecycle, liveness });

test("capacity: settled, exited and gone agents free their slot; unknown liveness holds it", () => {
  assert.equal(occupiesSlot(agent("a", "running", "live")), true);
  assert.equal(occupiesSlot(agent("a", "awaiting-owner", "live")), true);
  // R8 supersedes K1: a settled agent whose terminal still runs no longer holds a slot.
  assert.equal(occupiesSlot(agent("a", "settled", "live")), false);
  assert.equal(occupiesSlot(agent("a", "settled", "unknown")), false);
  assert.equal(occupiesSlot(agent("a", "running", "unknown")), true);
  assert.equal(occupiesSlot(agent("a", "exited", "live")), false);
  assert.equal(occupiesSlot(agent("a", "running", "finished")), false);
  assert.equal(occupiesSlot(agent("a", "starting", "removed")), false);
  assert.equal(
    countLiveChildren([agent("a", "running", "live"), agent("b", "exited", "removed")]),
    1,
  );
});

test("capacity: the cap refuses with the count, limit and what to do", () => {
  const settings = { ...DEFAULTS.delegation, maxConcurrentChildren: 2 };
  const one = [agent("a", "running", "live")];
  assert.deepEqual(checkCapacity(one, settings), { ok: true, value: 1 });
  const two = [...one, agent("b", "starting", "live"), agent("c", "exited", "removed")];
  const result = checkCapacity(two, settings);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.code, "capacity");
  assert.deepEqual(result.error.detail, { live: 2, limit: 2 });
  assert.match(result.error.action, /stop_agent|raise delegation\.maxConcurrentChildren/);
});

test("capacity: a settled agent does not count toward the concurrent cap", () => {
  const settings = { ...DEFAULTS.delegation, maxConcurrentChildren: 1 };
  assert.equal(checkCapacity([agent("a", "settled", "live")], settings).ok, true);
  // Negative control: the same agent still running does fill the slot.
  assert.equal(checkCapacity([agent("a", "running", "live")], settings).ok, false);
});

test("scope capacity: refuses at the limit with cause, action and counts", () => {
  const settings = { ...DEFAULTS.delegation, maxScopeAgents: 3 };
  assert.deepEqual(checkScopeCapacity(2, settings), { ok: true, value: 2 });
  const result = checkScopeCapacity(3, settings);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.code, "capacity");
  assert.match(result.error.message, /3 agents are live.*maxScopeAgents is 3/);
  assert.match(result.error.action, /raise delegation\.maxScopeAgents/);
  assert.deepEqual(result.error.detail, { liveInScope: 3, limit: 3 });
  assert.equal(checkScopeCapacity(4, settings).ok, false);
});
