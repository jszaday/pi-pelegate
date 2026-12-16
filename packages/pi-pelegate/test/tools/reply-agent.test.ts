import assert from "node:assert/strict";
import test from "node:test";
import {
  assertJsonRoundTrip,
  makeToolContext,
  serviceError,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import {
  FILE_HANDOFF_GUIDANCE,
  NOT_USER_APPROVAL_NOTICE,
} from "@jszaday/pelegate/presentation/format";
import { replyAgent } from "@jszaday/pelegate/tools/reply-agent";

// Phrases that present an agent's question or the owner's reply as the user's approval (FM-04).
const APPROVAL_CLAIM =
  /approved by the user|the user approved|user'?s approval|the user'?s (consent|instruction|decision|authori[sz]ation)|on the user'?s behalf/i;

/** Removes the one caution the tool is allowed to say, so only other approval wording is matched. */
const withoutNotice = (text: string) => text.split(NOT_USER_APPROVAL_NOTICE).join("");

test("reply_agent: schema has agent, message and files, and round-trips", () => {
  const t = registerOne(replyAgent);
  assert.deepEqual(t.properties(), ["agent", "message", "files"]);
  assertJsonRoundTrip(t.schema);
});

test("reply_agent: guidance carries the not-user-approval caution and ports the description", () => {
  const t = registerOne(replyAgent);
  assert.equal(t.tool.name, "reply_agent");
  assert.equal(
    t.tool.description,
    "Answer the exact pending await_owner question for a direct agent.",
  );
  assert.ok(t.tool.promptGuidelines?.includes(FILE_HANDOFF_GUIDANCE));
  assert.ok(t.tool.promptGuidelines?.some((g) => g.includes(NOT_USER_APPROVAL_NOTICE)));
  assert.doesNotMatch(
    JSON.stringify([t.tool.description, t.tool.promptGuidelines]),
    /herdsman|pane|workspace|supervisor|coordinator|worktree|manager|chief|project/i,
  );
});

test("reply_agent: guidance and result never present the question or reply as user approval", async () => {
  const h = makeToolContext();
  const t = registerOne(replyAgent, { ctx: h.ctx });
  const run = await t.run({ agent: "reviewer", message: "Yes, use the staging database." });
  const texts = [...(t.tool.promptGuidelines ?? []), t.tool.description, run.text];
  for (const text of texts) {
    assert.doesNotMatch(withoutNotice(text), APPROVAL_CLAIM, text);
  }
  assert.match(
    run.text,
    new RegExp(NOT_USER_APPROVAL_NOTICE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
});

test("reply_agent: negative control, the approval matcher catches a claim of user approval", () => {
  assert.match("The user approved this reply.", APPROVAL_CLAIM);
  assert.match("Approved by the user.", APPROVAL_CLAIM);
  assert.doesNotMatch(withoutNotice(NOT_USER_APPROVAL_NOTICE), APPROVAL_CLAIM);
});

test("reply_agent: success passes the request and records the reply", async () => {
  const h = makeToolContext();
  const run = await registerOne(replyAgent, { ctx: h.ctx }).run({
    agent: "reviewer",
    message: "Use staging.",
    files: ["result:scout#2"],
  });
  assert.equal(run.isError, false);
  assert.match(run.text, /Reply recorded for agent "reviewer"/);
  assert.doesNotMatch(run.text, /[0-9a-f]{8}-[0-9a-f]{4}/);
  assert.match(String(run.details["recordId"]), /^[0-9a-f]{8}-/);
  const [[request]] = h.stubs.messaging.callsOf("reply");
  assert.deepEqual(request, {
    agent: "reviewer",
    message: "Use staging.",
    files: ["result:scout#2"],
  });
});

test("reply_agent: the AbortSignal given to the tool reaches the service", async () => {
  const h = makeToolContext();
  const controller = new AbortController();
  await registerOne(replyAgent, { ctx: h.ctx }).run(
    { agent: "reviewer", message: "m" },
    controller.signal,
  );
  const [, signal] = h.stubs.messaging.callsOf("reply")[0]!;
  assert.equal(signal, controller.signal);
});

test("reply_agent: negative control, a call without a signal passes none to the service", async () => {
  const h = makeToolContext();
  const controller = new AbortController();
  await registerOne(replyAgent, { ctx: h.ctx }).run({ agent: "reviewer", message: "m" });
  const [, signal] = h.stubs.messaging.callsOf("reply")[0]!;
  assert.notEqual(signal, controller.signal);
  assert.equal(signal, undefined);
});

test("reply_agent: a ServiceError is formatted with cause, action and code", async () => {
  const h = makeToolContext();
  h.stubs.messaging.fail(
    "reply",
    serviceError({
      code: "no_pending_ask",
      message: 'Agent "reviewer" has no pending question.',
      action: "Wait for the agent to ask with await_owner, then reply.",
    }),
  );
  const run = await registerOne(replyAgent, { ctx: h.ctx }).run({
    agent: "reviewer",
    message: "m",
  });
  assert.equal(run.isError, true);
  assert.equal(
    run.text,
    'Agent "reviewer" has no pending question.\nAction: Wait for the agent to ask with await_owner, then reply.\n(code: no_pending_ask)',
  );
});

test("reply_agent: invalid agent label and blank answer fail before the service is called", async () => {
  const h = makeToolContext();
  const t = registerOne(replyAgent, { ctx: h.ctx });
  const label = await t.run({ agent: "Bad Label", message: "m" });
  assert.equal(label.isError, true);
  assert.match(label.text, /`agent`.*"Bad Label"/);
  const blank = await t.run({ agent: "reviewer", message: " " });
  assert.equal(blank.isError, true);
  assert.match(blank.text, /`message`/);
  assert.equal(h.stubs.messaging.calls.length, 0);
});

test("reply_agent: a valid agent label passes the check", async () => {
  const h = makeToolContext();
  const t = registerOne(replyAgent, { ctx: h.ctx });
  assert.equal((await t.run({ agent: "a".repeat(32), message: "m" })).isError, false);
  assert.equal((await t.run({ agent: "a".repeat(33), message: "m" })).isError, true);
});
