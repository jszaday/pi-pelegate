import assert from "node:assert/strict";
import test from "node:test";
import {
  assertJsonRoundTrip,
  makeToolContext,
  serviceError,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import { FILE_HANDOFF_GUIDANCE } from "@jszaday/pelegate/presentation/format";
import { steerAgent } from "@jszaday/pelegate/tools/steer-agent";

test("steer_agent: schema has agent, message and files, and round-trips", () => {
  const t = registerOne(steerAgent);
  assert.deepEqual(t.properties(), ["agent", "message", "files"]);
  assertJsonRoundTrip(t.schema);
});

test("steer_agent: metadata ports the guidance and avoids herdsman wording", () => {
  const t = registerOne(steerAgent);
  assert.equal(t.tool.name, "steer_agent");
  assert.deepEqual(t.tool.promptGuidelines, [FILE_HANDOFF_GUIDANCE]);
  assert.doesNotMatch(
    JSON.stringify([t.tool.description, t.tool.promptGuidelines]),
    /herdsman|pane|workspace|supervisor|coordinator|worktree|manager|chief|project/i,
  );
});

test("steer_agent: success passes the request and reports the record without interrupting", async () => {
  const h = makeToolContext();
  const t = registerOne(steerAgent, { ctx: h.ctx });
  const run = await t.run({
    agent: "reviewer",
    message: "Focus on token refresh.",
    files: ["result:scout#1"],
  });
  assert.equal(run.isError, false);
  assert.match(run.text, /Steering message recorded for agent "reviewer"/);
  assert.match(run.text, /does not interrupt the current operation/);
  assert.doesNotMatch(run.text, /[0-9a-f]{8}-[0-9a-f]{4}|poll/);
  assert.match(String(run.details["recordId"]), /^4{8}-/);
  assert.match(String(run.details["requestId"]), /^2{8}-/);
  const [[request]] = h.stubs.messaging.callsOf("steer");
  assert.deepEqual(request, {
    agent: "reviewer",
    message: "Focus on token refresh.",
    files: ["result:scout#1"],
  });
});

test("steer_agent: files is omitted from the request when not given", async () => {
  const h = makeToolContext();
  await registerOne(steerAgent, { ctx: h.ctx }).run({ agent: "reviewer", message: "m" });
  assert.deepEqual(h.stubs.messaging.callsOf("steer")[0]![0], { agent: "reviewer", message: "m" });
});

test("steer_agent: the AbortSignal given to the tool reaches the service", async () => {
  const h = makeToolContext();
  const controller = new AbortController();
  await registerOne(steerAgent, { ctx: h.ctx }).run(
    { agent: "reviewer", message: "m" },
    controller.signal,
  );
  const [, signal] = h.stubs.messaging.callsOf("steer")[0]!;
  assert.equal(signal, controller.signal);
});

test("steer_agent: negative control, a call without a signal passes none to the service", async () => {
  const h = makeToolContext();
  const controller = new AbortController();
  await registerOne(steerAgent, { ctx: h.ctx }).run({ agent: "reviewer", message: "m" });
  const [, signal] = h.stubs.messaging.callsOf("steer")[0]!;
  assert.notEqual(signal, controller.signal);
  assert.equal(signal, undefined);
});

test("steer_agent: a ServiceError is formatted with cause, action and code", async () => {
  const h = makeToolContext();
  h.stubs.messaging.fail(
    "steer",
    serviceError({
      code: "not_live",
      message: 'Agent "reviewer" has no active assignment.',
      action: "Check list_agents, then steer an agent that is working.",
    }),
  );
  const run = await registerOne(steerAgent, { ctx: h.ctx }).run({
    agent: "reviewer",
    message: "m",
  });
  assert.equal(run.isError, true);
  assert.equal(
    run.text,
    'Agent "reviewer" has no active assignment.\nAction: Check list_agents, then steer an agent that is working.\n(code: not_live)',
  );
});

test("steer_agent: invalid agent label and blank message fail before the service is called", async () => {
  const h = makeToolContext();
  const t = registerOne(steerAgent, { ctx: h.ctx });
  const label = await t.run({ agent: "Bad Label", message: "m" });
  assert.equal(label.isError, true);
  assert.match(label.text, /`agent`.*"Bad Label"/);
  assert.match(label.text, /valid: lowercase/);
  const blank = await t.run({ agent: "reviewer", message: "   " });
  assert.equal(blank.isError, true);
  assert.match(blank.text, /`message`/);
  assert.equal(h.stubs.messaging.calls.length, 0);
});

test("steer_agent: valid agent labels pass the check", async () => {
  const h = makeToolContext();
  const t = registerOne(steerAgent, { ctx: h.ctx });
  for (const agent of ["a", "review-auth_2", "a".repeat(32)]) {
    assert.equal((await t.run({ agent, message: "m" })).isError, false, agent);
  }
  assert.equal((await t.run({ agent: "a".repeat(33), message: "m" })).isError, true);
});
