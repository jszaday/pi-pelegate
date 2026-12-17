import assert from "node:assert/strict";
import test from "node:test";
import {
  assertJsonRoundTrip,
  makeToolContext,
  serviceError,
} from "@jszaday/pelegate/testing/stub-services";
import { NOT_USER_APPROVAL_NOTICE } from "@jszaday/pelegate/presentation/format";
import { answerToolCall } from "@jszaday/pelegate/tools/answer-tool-call";
import { registerOne } from "../support/pi-tool-host.ts";

test("answer_tool_call: schema fields, JSON round trip and no pattern", () => {
  const t = registerOne(answerToolCall);
  assert.deepEqual(t.properties(), ["agent", "decision", "approvalId", "tool", "reason", "scope"]);
  assertJsonRoundTrip(t.schema);
  const decision = (t.schema as { properties: { decision: { enum: string[] } } }).properties
    .decision;
  assert.deepEqual(decision.enum, ["approve", "deny", "revoke"]);
});

test("answer_tool_call: guidance carries the not-user-approval caution", () => {
  const t = registerOne(answerToolCall);
  assert.ok(t.tool.promptGuidelines?.some((g) => g.includes(NOT_USER_APPROVAL_NOTICE)));
});

test("answer_tool_call: the request reaches the service as given and the result is not user approval", async () => {
  const h = makeToolContext();
  const run = await registerOne(answerToolCall, { ctx: h.ctx }).run({
    agent: "reviewer",
    decision: "approve",
    approvalId: "appr-1",
    scope: "run",
    reason: "needed for the build",
  });
  assert.equal(run.isError, false);
  const [[request]] = h.stubs.messaging.callsOf("answerToolCall");
  assert.deepEqual(request, {
    agent: "reviewer",
    decision: "approve",
    approvalId: "appr-1",
    scope: "run",
    reason: "needed for the build",
  });
  assert.match(run.text, /decision of owner agent owner-session/);
  assert.ok(run.text.includes(NOT_USER_APPROVAL_NOTICE));
  assert.equal(run.details["decidedBy"], "owner-session");
});

test("answer_tool_call: a revoke passes the tool and no approval id", async () => {
  const h = makeToolContext();
  await registerOne(answerToolCall, { ctx: h.ctx }).run({
    agent: "reviewer",
    decision: "revoke",
    tool: "bash",
  });
  assert.deepEqual(h.stubs.messaging.callsOf("answerToolCall")[0]![0], {
    agent: "reviewer",
    decision: "revoke",
    tool: "bash",
  });
});

test("answer_tool_call: a malformed label is refused before the service is called", async () => {
  const h = makeToolContext();
  const run = await registerOne(answerToolCall, { ctx: h.ctx }).run({
    agent: "Bad Label",
    decision: "deny",
    approvalId: "a",
  });
  assert.equal(run.isError, true);
  assert.match(run.text, /agent/);
  assert.deepEqual(h.stubs.messaging.callsOf("answerToolCall"), []);
});

test("answer_tool_call: a refusal from the service reaches the model with cause and action", async () => {
  const h = makeToolContext();
  h.stubs.messaging.fail(
    "answerToolCall",
    serviceError({
      code: "no_pending_approval",
      message: "Approval a-1 already answered.",
      action: "Nothing more to do.",
    }),
  );
  const run = await registerOne(answerToolCall, { ctx: h.ctx }).run({
    agent: "reviewer",
    decision: "approve",
    approvalId: "a-1",
  });
  assert.equal(run.isError, true);
  assert.match(run.text, /already answered/);
  assert.match(run.text, /Nothing more to do/);
  assert.match(run.text, /no_pending_approval/);
});

test("answer_tool_call: the AbortSignal reaches the service", async () => {
  const h = makeToolContext();
  const controller = new AbortController();
  await registerOne(answerToolCall, { ctx: h.ctx }).run(
    { agent: "reviewer", decision: "deny", approvalId: "a" },
    controller.signal,
  );
  assert.equal(h.stubs.messaging.callsOf("answerToolCall")[0]![1], controller.signal);
});
