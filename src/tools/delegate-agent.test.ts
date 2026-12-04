import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import { VALID_THINKING_LEVELS } from "../definitions/agent-definitions.ts";
import {
  assertJsonRoundTrip,
  delegateResult,
  gateInput,
  makeToolContext,
  registerOne,
  serviceError,
  settingsWith,
} from "../../test/support/stub-services.ts";
import { delegateAgent, THINKING_LEVELS } from "./delegate-agent.ts";

const BASE = ["definition", "task", "label", "files"];

test("delegate_agent: schema under default settings has no model, thinking or cwd", () => {
  const t = registerOne(delegateAgent);
  assert.deepEqual(t.properties(), BASE);
  assertJsonRoundTrip(t.schema);
});

test("delegate_agent: model gate adds model and thinking, cwd gate adds cwd", () => {
  const model = registerOne(delegateAgent, {
    gate: gateInput(settingsWith((s) => (s.delegation.allowAgentModelOverrides = true))),
  });
  assert.deepEqual(model.properties(), [...BASE, "model", "thinking"]);
  assertJsonRoundTrip(model.schema);
  const cwd = registerOne(delegateAgent, {
    gate: gateInput(settingsWith((s) => (s.delegation.allowAgentCwdOverride = true))),
  });
  assert.deepEqual(cwd.properties(), [...BASE, "cwd"]);
  assertJsonRoundTrip(cwd.schema);
});

test("delegate_agent: negative control, assertJsonRoundTrip rejects a pattern", () => {
  const bad = Type.Object({ label: Type.String({ pattern: "^[a-z]+$" }) });
  assert.throws(() => assertJsonRoundTrip(bad), /pattern/);
});

test("delegate_agent: thinking levels match the definitions list", () => {
  assert.deepEqual([...THINKING_LEVELS], [...VALID_THINKING_LEVELS]);
});

test("delegate_agent: metadata ports the guidance and asks for purpose and output", () => {
  const t = registerOne(delegateAgent);
  assert.equal(t.tool.name, "delegate_agent");
  assert.ok(t.tool.promptGuidelines?.some((g) => /purpose and the expected output/.test(g)));
  assert.ok(t.tool.promptGuidelines?.some((g) => /`files`/.test(g)));
  assert.doesNotMatch(
    JSON.stringify([t.tool.description, t.tool.promptGuidelines]),
    /herdsman|pane|workspace|supervisor|coordinator|worktree/i,
  );
});

test("delegate_agent: success passes the request to the service and reports the agent", async () => {
  const h = makeToolContext();
  h.stubs.delegation.setResult("delegate", {
    ok: true,
    value: delegateResult({ warnings: ["skipped notes.bin"] }),
  });
  const t = registerOne(delegateAgent, { ctx: h.ctx });
  const run = await t.run({
    definition: "reviewer",
    task: "Review auth; report findings.",
    label: "review-auth",
    files: ["result:scout#1"],
  });
  assert.equal(run.isError, false);
  assert.match(run.text, /Delegated to reviewer agent "reviewer"/);
  assert.match(run.text, /hc attach t-1/);
  assert.match(run.text, /Warning: skipped notes.bin/);
  assert.equal(run.details["terminalId"], "t-1");
  const [[request]] = h.stubs.delegation.callsOf("delegate");
  assert.deepEqual(request, {
    definition: "reviewer",
    task: "Review auth; report findings.",
    label: "review-auth",
    files: ["result:scout#1"],
  });
});

test("delegate_agent: gated fields reach the service when given", async () => {
  const h = makeToolContext();
  const t = registerOne(delegateAgent, { ctx: h.ctx });
  await t.run({ definition: "d", task: "t", model: "p/m", thinking: "high", cwd: "/x" });
  assert.deepEqual(h.stubs.delegation.callsOf("delegate")[0]![0], {
    definition: "d",
    task: "t",
    model: "p/m",
    thinking: "high",
    cwd: "/x",
  });
});

test("delegate_agent: a ServiceError is formatted with cause, action and code", async () => {
  const h = makeToolContext();
  h.stubs.delegation.fail(
    "delegate",
    serviceError({
      code: "depth_exceeded",
      message: "Depth 2 of 2 reached.",
      action: "Do the work yourself.",
    }),
  );
  const run = await registerOne(delegateAgent, { ctx: h.ctx }).run({ definition: "d", task: "t" });
  assert.equal(run.isError, true);
  assert.equal(
    run.text,
    "Depth 2 of 2 reached.\nAction: Do the work yourself.\n(code: depth_exceeded)",
  );
});

test("delegate_agent: invalid label, thinking and blank task fail before the service is called", async () => {
  const h = makeToolContext();
  const t = registerOne(delegateAgent, { ctx: h.ctx });
  const label = await t.run({ definition: "d", task: "t", label: "Bad Label" });
  assert.equal(label.isError, true);
  assert.match(label.text, /`label`.*"Bad Label"/);
  assert.match(label.text, /valid: lowercase/);
  const thinking = await t.run({ definition: "d", task: "t", thinking: "turbo" });
  assert.match(thinking.text, /`thinking`.*valid: off, minimal, low, medium, high, xhigh, max/);
  const task = await t.run({ definition: "d", task: "   " });
  assert.match(task.text, /`task`/);
  assert.equal(h.stubs.delegation.calls.length, 0);
});

test("delegate_agent: a valid label passes the check", async () => {
  const h = makeToolContext();
  const t = registerOne(delegateAgent, { ctx: h.ctx });
  for (const label of ["a", "review-auth_2", "a".repeat(32)]) {
    assert.equal((await t.run({ definition: "d", task: "t", label })).isError, false, label);
  }
  assert.equal((await t.run({ definition: "d", task: "t", label: "a".repeat(33) })).isError, true);
});
