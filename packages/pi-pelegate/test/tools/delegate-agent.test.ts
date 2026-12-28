import assert from "node:assert/strict";
import test from "node:test";
import { VALID_THINKING_LEVELS } from "@jszaday/pelegate/definitions/agent-definitions";
import {
  assertJsonRoundTrip,
  delegateResult,
  gateInput,
  makeToolContext,
  ownerScope,
  serviceError,
  settingsWith,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import { delegateAgent, THINKING_LEVELS } from "@jszaday/pelegate/tools/delegate-agent";

const BASE = ["definition", "task", "label", "files", "harness"];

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

test("delegate_agent: thinking levels match the definitions list", () => {
  assert.deepEqual([...THINKING_LEVELS], [...VALID_THINKING_LEVELS]);
});

test("delegate_agent: metadata ports the guidance and asks for purpose and output", () => {
  const t = registerOne(delegateAgent);
  assert.equal(t.tool.name, "delegate_agent");
  assert.match(JSON.stringify(t.schema), /purpose and the expected output/);
  assert.ok(t.tool.promptGuidelines?.some((g) => /`files`/.test(g)));
  assert.doesNotMatch(
    JSON.stringify([t.tool.description, t.tool.promptGuidelines]),
    /herdsman|pane|workspace|supervisor|coordinator|worktree/i,
  );
});

test("delegate_agent: the description names the harnesses and where to see them", () => {
  const d = registerOne(delegateAgent).tool.description;
  assert.match(d, /harness: claude/);
  assert.match(d, /pi by default/);
  assert.match(d, /`harness: any` the parameter decides, else the user's setting/);
  assert.match(d, /list_agents/);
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
  assert.doesNotMatch(run.text, /hc attach|22222222|\/work\/project/);
  assert.match(run.text, /do not poll/);
  assert.equal(run.details["attachCommand"], "hc attach t-1");
  assert.equal(run.details["requestId"], "22222222-2222-4222-8222-222222222222");
  assert.equal(run.details["cwd"], "/work/project");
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

test("delegate_agent: the result states the effective model and its source, or says host default", async () => {
  const h = makeToolContext();
  const t = registerOne(delegateAgent, { ctx: h.ctx });
  h.stubs.delegation.setResult("delegate", {
    ok: true,
    value: delegateResult({ model: "p/m", modelSource: "override" }),
  });
  const named = await t.run({ definition: "d", task: "t" });
  assert.match(named.text, /^model: p\/m \(override\)$/m);
  assert.equal(named.details["modelSource"], "override");
  h.stubs.delegation.setResult("delegate", {
    ok: true,
    value: delegateResult({ model: "o/m", modelSource: "owner" }),
  });
  assert.match((await t.run({ definition: "d", task: "t" })).text, /^model: o\/m \(owner\)$/m);
  h.stubs.delegation.setResult("delegate", {
    ok: true,
    value: delegateResult({ modelSource: "host default" }),
  });
  const unknown = await t.run({ definition: "d", task: "t" });
  assert.match(unknown.text, /^model: host default$/m);
  assert.doesNotMatch(unknown.text, /\(/);
});

test("delegate_agent: gated fields reach the service when their gates are on", async () => {
  const settings = settingsWith((s) => {
    s.delegation.allowAgentModelOverrides = true;
    s.delegation.allowAgentCwdOverride = true;
  });
  const h = makeToolContext({ settings });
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

test("delegate_agent: model, thinking and cwd are refused at runtime when their gates are off", async () => {
  const h = makeToolContext();
  const t = registerOne(delegateAgent, { ctx: h.ctx });
  const model = await t.run({ definition: "d", task: "t", model: "p/m" });
  assert.equal(model.isError, true);
  assert.match(model.text, /`model` is not allowed/);
  assert.match(model.text, /delegation\.allowAgentModelOverrides/);
  assert.match(model.text, /to true in their global \(not project\) pelegate settings/);
  assert.match(model.text, /\(code: not_allowed\)/);
  const thinking = await t.run({ definition: "d", task: "t", thinking: "high" });
  assert.match(thinking.text, /`thinking` is not allowed/);
  const cwd = await t.run({ definition: "d", task: "t", cwd: "/x" });
  assert.match(cwd.text, /`cwd` is not allowed/);
  assert.match(cwd.text, /delegation\.allowAgentCwdOverride/);
  assert.equal(h.stubs.delegation.calls.length, 0);
});

test("delegate_agent: a child never gets cwd, even with the setting on", async () => {
  const settings = settingsWith((s) => (s.delegation.allowAgentCwdOverride = true));
  const scope = ownerScope({ depth: 1, isChild: true });
  assert.ok(
    !registerOne(delegateAgent, { gate: gateInput(settings, scope) })
      .properties()
      .includes("cwd"),
  );
  assert.ok(
    registerOne(delegateAgent, { gate: gateInput(settings) })
      .properties()
      .includes("cwd"),
  );
  const h = makeToolContext({ settings, scope });
  const run = await registerOne(delegateAgent, { ctx: h.ctx }).run({
    definition: "d",
    task: "t",
    cwd: "/x",
  });
  assert.match(run.text, /Only a top-level owner/);
  assert.equal(h.stubs.delegation.calls.length, 0);
});

test("delegate_agent: thinking serializes as a plain string enum, not anyOf", () => {
  const settings = settingsWith((s) => (s.delegation.allowAgentModelOverrides = true));
  const t = registerOne(delegateAgent, { gate: gateInput(settings) });
  const thinking = JSON.parse(JSON.stringify(t.schema)).properties.thinking;
  assert.equal(thinking.type, "string");
  assert.deepEqual(thinking.enum, [...THINKING_LEVELS]);
  assert.equal(thinking.anyOf, undefined);
});

test("delegate_agent: the caller's AbortSignal reaches the service", async () => {
  const h = makeToolContext();
  const t = registerOne(delegateAgent, { ctx: h.ctx });
  const controller = new AbortController();
  await t.run({ definition: "d", task: "t" }, controller.signal);
  assert.equal(h.stubs.delegation.callsOf("delegate")[0]![1], controller.signal);
  // negative control: a run without a signal records none, so the assertion above can fail
  await t.run({ definition: "d", task: "t" });
  assert.equal(h.stubs.delegation.callsOf("delegate")[1]![1], undefined);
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
  const h = makeToolContext({
    settings: settingsWith((s) => (s.delegation.allowAgentModelOverrides = true)),
  });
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

test("delegate_agent: harness reaches the service and the result shows the harness used", async () => {
  const h = makeToolContext();
  h.stubs.delegation.setResult("delegate", {
    ok: true,
    value: delegateResult({ harness: "claude" }),
  });
  const t = registerOne(delegateAgent, { ctx: h.ctx });
  const run = await t.run({ definition: "reviewer", task: "go", harness: "claude" });
  assert.match(run.text, /^harness: claude$/m);
  assert.equal(run.details["harness"], "claude");
  assert.equal(
    (h.stubs.delegation.callsOf("delegate")[0]![0] as { harness?: string }).harness,
    "claude",
  );
  const bad = await t.run({ definition: "reviewer", task: "go", harness: "other" });
  assert.equal(bad.isError, true);
  assert.equal(h.stubs.delegation.callsOf("delegate").length, 1);
});
