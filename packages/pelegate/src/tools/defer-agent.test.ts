import assert from "node:assert/strict";
import test from "node:test";
import { makeToolContext } from "../../test/support/stub-services.ts";
import { deferAgent } from "./defer-agent.ts";

test("defer_agent records a defer and names the minutes", async () => {
  const { ctx, stubs } = makeToolContext();
  stubs.status.setResult("deferAttention", {
    ok: true,
    value: { label: "w", minutes: 7, deferred: 1, nextReminderAt: 1_000_000 },
  });
  const result = await deferAgent.execute({ agent: "w", minutes: 7 }, ctx, undefined);
  assert.match(result.text, /deferred for 7 minutes/);
  assert.deepEqual(stubs.status.callsOf("deferAttention"), [["w", 7]]);
  assert.equal((result.details as { minutes: number }).minutes, 7);
});

test("defer_agent says when nothing was outstanding to defer", async () => {
  const { ctx, stubs } = makeToolContext();
  stubs.status.setResult("deferAttention", {
    ok: true,
    value: { label: "w", minutes: 7, deferred: 0, nextReminderAt: 1_000_000 },
  });
  const result = await deferAgent.execute({ agent: "w", minutes: 7 }, ctx, undefined);
  assert.match(result.text, /nothing was deferred/);
  assert.doesNotMatch(result.text, /deferred for 7 minutes/);
});

test("defer_agent refuses a malformed label and a non-whole minute count", async () => {
  const { ctx } = makeToolContext();
  const badLabel = await deferAgent.execute({ agent: "Not A Label", minutes: 5 }, ctx, undefined);
  assert.ok(badLabel.isError);
  assert.match(badLabel.text, /invalid_request/);
  for (const minutes of [2.5, 0, -1]) {
    const result = await deferAgent.execute({ agent: "w", minutes }, ctx, undefined);
    assert.ok(result.isError, `minutes ${minutes}`);
    assert.match(result.text, /invalid_request/);
  }
});

test("defer_agent maps a not_found outcome to an error result", async () => {
  const { ctx, stubs } = makeToolContext();
  stubs.status.fail("deferAttention", {
    code: "not_found",
    message: 'No live agent "x" to defer.',
    action: "Use list_agents.",
  });
  const result = await deferAgent.execute({ agent: "x", minutes: 5 }, ctx, undefined);
  assert.ok(result.isError);
  assert.match(result.text, /not_found/);
});
