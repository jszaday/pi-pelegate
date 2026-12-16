import assert from "node:assert/strict";
import test from "node:test";
import {
  assertJsonRoundTrip,
  makeToolContext,
  serviceError,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import { FILE_HANDOFF_GUIDANCE } from "@jszaday/pelegate/presentation/format";
import { interruptAgent } from "@jszaday/pelegate/tools/interrupt-agent";

const receipt = {
  label: "reviewer",
  recordId: "44444444-4444-4444-8444-444444444444",
  requestId: "22222222-2222-4222-8222-222222222222",
  attachments: [],
};

test("interrupt_agent: schema has agent, message and files, and round-trips", () => {
  const t = registerOne(interruptAgent);
  assert.deepEqual(t.properties(), ["agent", "message", "files"]);
  assertJsonRoundTrip(t.schema);
});

test("interrupt_agent: metadata ports the description and avoids herdsman wording", () => {
  const t = registerOne(interruptAgent);
  assert.equal(t.tool.name, "interrupt_agent");
  assert.deepEqual(t.tool.promptGuidelines, [FILE_HANDOFF_GUIDANCE]);
  assert.match(t.tool.description, /Acceptance does not prove settlement or continuation/);
  assert.doesNotMatch(
    JSON.stringify([t.tool.description, t.tool.promptGuidelines]),
    /herdsman|pane|workspace|supervisor|coordinator|worktree|manager|chief|project/i,
  );
});

test("interrupt_agent: success reports the hc key and outcome, and says acceptance is not settlement", async () => {
  const h = makeToolContext();
  const run = await registerOne(interruptAgent, { ctx: h.ctx }).run({
    agent: "reviewer",
    message: "Use the cached token instead.",
  });
  assert.equal(run.isError, false);
  assert.match(run.text, /Interrupt requested for agent "reviewer"/);
  assert.doesNotMatch(run.text, /[0-9a-f]{8}-[0-9a-f]{4}/);
  assert.match(String(run.details["recordId"]), /^4{8}-/);
  assert.match(run.text, /hc reported key Escape and outcome stopped\./);
  assert.doesNotMatch(run.text, /No live terminal/);
  assert.match(run.text, /Acceptance does not prove the agent settled/);
  const [[request]] = h.stubs.messaging.callsOf("interrupt");
  assert.deepEqual(request, { agent: "reviewer", message: "Use the cached token instead." });
});

test("interrupt_agent: without a live terminal, says hc was not signalled", async () => {
  const h = makeToolContext();
  h.stubs.messaging.setResult("interrupt", { ok: true, value: receipt });
  const run = await registerOne(interruptAgent, { ctx: h.ctx }).run({
    agent: "reviewer",
    message: "m",
  });
  assert.equal(run.isError, false);
  assert.match(run.text, /No live terminal for this agent, so hc was not signalled/);
  assert.doesNotMatch(run.text, /hc reported key/);
});

test("interrupt_agent: the AbortSignal given to the tool reaches the service", async () => {
  const h = makeToolContext();
  const controller = new AbortController();
  await registerOne(interruptAgent, { ctx: h.ctx }).run(
    { agent: "reviewer", message: "m" },
    controller.signal,
  );
  const [, signal] = h.stubs.messaging.callsOf("interrupt")[0]!;
  assert.equal(signal, controller.signal);
});

test("interrupt_agent: negative control, a call without a signal passes none to the service", async () => {
  const h = makeToolContext();
  const controller = new AbortController();
  await registerOne(interruptAgent, { ctx: h.ctx }).run({ agent: "reviewer", message: "m" });
  const [, signal] = h.stubs.messaging.callsOf("interrupt")[0]!;
  assert.notEqual(signal, controller.signal);
  assert.equal(signal, undefined);
});

test("interrupt_agent: a ServiceError is formatted with cause, action and code", async () => {
  const h = makeToolContext();
  h.stubs.messaging.fail(
    "interrupt",
    serviceError({
      code: "hc_unavailable",
      message: "hc is not reachable at the resolved endpoint.",
      action: "Start hc, then retry interrupt_agent.",
    }),
  );
  const run = await registerOne(interruptAgent, { ctx: h.ctx }).run({
    agent: "reviewer",
    message: "m",
  });
  assert.equal(run.isError, true);
  assert.equal(
    run.text,
    "hc is not reachable at the resolved endpoint.\nAction: Start hc, then retry interrupt_agent.\n(code: hc_unavailable)",
  );
});

test("interrupt_agent: invalid agent label and blank message fail before the service is called", async () => {
  const h = makeToolContext();
  const t = registerOne(interruptAgent, { ctx: h.ctx });
  const label = await t.run({ agent: "Bad Label", message: "m" });
  assert.equal(label.isError, true);
  assert.match(label.text, /`agent`.*"Bad Label"/);
  const blank = await t.run({ agent: "reviewer", message: "" });
  assert.equal(blank.isError, true);
  assert.match(blank.text, /`message`/);
  assert.equal(h.stubs.messaging.calls.length, 0);
});

test("interrupt_agent: a valid agent label passes the check", async () => {
  const h = makeToolContext();
  const t = registerOne(interruptAgent, { ctx: h.ctx });
  assert.equal((await t.run({ agent: "review-auth_2", message: "m" })).isError, false);
  assert.equal((await t.run({ agent: "a".repeat(33), message: "m" })).isError, true);
});
