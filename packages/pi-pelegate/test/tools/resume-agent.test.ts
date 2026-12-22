import assert from "node:assert/strict";
import test from "node:test";
import {
  assertJsonRoundTrip,
  delegateResult,
  makeToolContext,
  serviceError,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import { resumeAgent } from "@jszaday/pelegate/tools/resume-agent";

test("resume_agent: schema has session, task and files, and round-trips as JSON", () => {
  const t = registerOne(resumeAgent);
  assert.deepEqual(t.properties(), ["session", "task", "files"]);
  assertJsonRoundTrip(t.schema);
  assert.equal(t.tool.name, "resume_agent");
  assert.ok(t.tool.promptGuidelines?.some((g) => /`files`/.test(g)));
  assert.doesNotMatch(
    JSON.stringify([t.tool.description, t.schema]),
    /herdsman|pane|workspace|supervisor|coordinator|worktree/i,
  );
});

test("resume_agent: success passes the request to the service and reports the agent", async () => {
  const h = makeToolContext();
  h.stubs.delegation.setResult("resume", { ok: true, value: delegateResult({ label: "scout" }) });
  const run = await registerOne(resumeAgent, { ctx: h.ctx }).run({
    session: "result:scout#1",
    task: "Continue with part two.",
    files: ["/tmp/notes.md"],
  });
  assert.equal(run.isError, false);
  assert.match(run.text, /Resumed reviewer agent "scout"/);
  assert.doesNotMatch(run.text, /hc attach|22222222|\/work\/project/);
  assert.equal(run.details["attachCommand"], "hc attach t-1");
  assert.equal(run.details["requestId"], "22222222-2222-4222-8222-222222222222");
  assert.deepEqual(h.stubs.delegation.callsOf("resume")[0]![0], {
    session: "result:scout#1",
    task: "Continue with part two.",
    files: ["/tmp/notes.md"],
  });
});

test("resume_agent: the result states the model and its source, like delegate_agent", async () => {
  const h = makeToolContext();
  const t = registerOne(resumeAgent, { ctx: h.ctx });
  h.stubs.delegation.setResult("resume", {
    ok: true,
    value: delegateResult({ model: "p/m", modelSource: "override" }),
  });
  const named = await t.run({ session: "result:scout#1", task: "More." });
  assert.match(named.text, /^model: p\/m \(override\)$/m);
  assert.equal(named.details["model"], "p/m");
  assert.equal(named.details["modelSource"], "override");
  h.stubs.delegation.setResult("resume", { ok: true, value: delegateResult() });
  assert.match(
    (await t.run({ session: "result:scout#1", task: "More." })).text,
    /^model: host default$/m,
  );
});

test("resume_agent: a ServiceError is formatted with cause, action and code", async () => {
  const h = makeToolContext();
  h.stubs.delegation.fail(
    "resume",
    serviceError({
      code: "retired",
      message: "Session is retired.",
      action: "Delegate a fresh agent.",
    }),
  );
  const run = await registerOne(resumeAgent, { ctx: h.ctx }).run({ session: "s", task: "t" });
  assert.equal(run.isError, true);
  assert.equal(run.text, "Session is retired.\nAction: Delegate a fresh agent.\n(code: retired)");
});

test("resume_agent: blank session or task fails before the service is called", async () => {
  const h = makeToolContext();
  const t = registerOne(resumeAgent, { ctx: h.ctx });
  assert.match((await t.run({ session: " ", task: "t" })).text, /`session`/);
  assert.match((await t.run({ session: "s", task: " " })).text, /`task`/);
  assert.equal(h.stubs.delegation.calls.length, 0);
});

test("resume_agent: the caller's AbortSignal reaches the service", async () => {
  const h = makeToolContext();
  const t = registerOne(resumeAgent, { ctx: h.ctx });
  const controller = new AbortController();
  await t.run({ session: "s", task: "t" }, controller.signal);
  assert.equal(h.stubs.delegation.callsOf("resume")[0]![1], controller.signal);
  await t.run({ session: "s", task: "t" });
  assert.equal(h.stubs.delegation.callsOf("resume")[1]![1], undefined);
});

test('resume_agent: the result says what approvalTools "*" became, and nothing without it', async () => {
  const h = makeToolContext();
  const t = registerOne(resumeAgent, { ctx: h.ctx });
  const approvalExpansion = { gated: ["bash"], ownerGated: [], unusable: [] };
  h.stubs.delegation.setResult("resume", {
    ok: true,
    value: delegateResult({ approvalExpansion }),
  });
  const run = await t.run({ session: "result:scout#1", task: "More." });
  assert.match(run.text, /^approval \("\*"\): its calls to bash wait for your answer\.$/m);
  assert.deepEqual(run.details["approvalExpansion"], approvalExpansion);
  h.stubs.delegation.setResult("resume", { ok: true, value: delegateResult() });
  const plain = await t.run({ session: "result:scout#1", task: "More." });
  assert.doesNotMatch(plain.text, /approval/);
  assert.equal("approvalExpansion" in plain.details, false);
});
