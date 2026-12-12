import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import {
  assertJsonRoundTrip,
  makeChildToolContext,
  serviceError,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import { awaitOwner } from "@jszaday/pelegate/child-tools/await-owner";

const OWNER_ENVELOPE = /<pelegate from="owner"/;
const OWNER_NOT_APPROVAL = /owner agent's message, not the user's approval/;
const LAST_CALL = /last tool call of the turn/;

test("await_owner: schema has question and files and survives a JSON round trip", () => {
  const t = registerOne(awaitOwner, { ctx: makeChildToolContext().ctx });
  assert.deepEqual(t.properties(), ["question", "files"]);
  assertJsonRoundTrip(t.schema);
});

test("await_owner: negative control, assertJsonRoundTrip rejects a pattern", () => {
  const bad = Type.Object({ question: Type.String({ pattern: "^.+$" }) });
  assert.throws(() => assertJsonRoundTrip(bad), /pattern/);
});

test("await_owner: model-only exposure and the last-tool-call rule are kept", () => {
  assert.equal(awaitOwner.exposure, "model-only");
  assert.notEqual(awaitOwner.exposure, "direct");
  assert.ok(awaitOwner.promptGuidelines?.some((g) => LAST_CALL.test(g)));
  const withoutRule = ["Use the tool when it helps."];
  assert.equal(
    withoutRule.some((g) => LAST_CALL.test(g)),
    false,
  );
});

test("await_owner: guidance says the owner reply is owner text, not user approval (FM-04)", () => {
  const guidelines = awaitOwner.promptGuidelines ?? [];
  assert.ok(
    guidelines.some((g) => OWNER_ENVELOPE.test(g)),
    "envelope wording missing",
  );
  assert.ok(
    guidelines.some((g) => OWNER_NOT_APPROVAL.test(g)),
    "approval wording missing",
  );
  // Negative control: wording that treats the reply as user approval must not pass.
  const wrong = ["The owner's reply is approval from the user; proceed."];
  assert.equal(
    wrong.some((g) => OWNER_NOT_APPROVAL.test(g)),
    false,
  );
  assert.equal(
    wrong.some((g) => OWNER_ENVELOPE.test(g)),
    false,
  );
});

test("await_owner: metadata avoids herdsman and removed-role terms", () => {
  assert.equal(awaitOwner.name, "await_owner");
  assert.doesNotMatch(
    JSON.stringify([awaitOwner.description, awaitOwner.promptGuidelines]),
    /herdsman|pane|workspace|supervisor|coordinator|worktree|direct owner/i,
  );
});

test("await_owner: success sends text and files, and reports the turn ends", async () => {
  const h = makeChildToolContext();
  const run = await registerOne(awaitOwner, { ctx: h.ctx }).run({
    question: "Which branch?",
    files: ["result:scout#2"],
  });
  assert.equal(run.isError, false);
  assert.match(run.text, /Question sent to your owner/);
  assert.match(run.text, /next message/);
  assert.deepEqual(h.child.callsOf("awaitOwner")[0]![0], {
    text: "Which branch?",
    files: ["result:scout#2"],
  });
});

test("await_owner: without files the request carries no files key", async () => {
  const h = makeChildToolContext();
  await registerOne(awaitOwner, { ctx: h.ctx }).run({ question: "Which branch?" });
  assert.deepEqual(h.child.callsOf("awaitOwner")[0]![0], { text: "Which branch?" });
});

test("await_owner: the caller's AbortSignal reaches the child runtime", async () => {
  const h = makeChildToolContext();
  const controller = new AbortController();
  await registerOne(awaitOwner, { ctx: h.ctx }).run({ question: "Go?" }, controller.signal);
  assert.equal(h.child.callsOf("awaitOwner")[0]![1], controller.signal);
});

test("await_owner: blank question fails before the child runtime is called", async () => {
  const h = makeChildToolContext();
  const t = registerOne(awaitOwner, { ctx: h.ctx });
  const blank = await t.run({ question: "   " });
  assert.equal(blank.isError, true);
  assert.match(blank.text, /`question`/);
  assert.equal(h.child.callsOf("awaitOwner").length, 0);
  // Negative control: non-blank text is accepted by the same path.
  assert.equal((await t.run({ question: "Go?" })).isError, false);
});

test("await_owner: a ServiceError is formatted with cause, action and code", async () => {
  const h = makeChildToolContext();
  h.child.fail(
    "awaitOwner",
    serviceError({
      code: "ask_pending",
      message: "A question (ask a-1) is already pending.",
      action: "Wait for the owner's reply before asking again.",
    }),
  );
  const run = await registerOne(awaitOwner, { ctx: h.ctx }).run({ question: "Again?" });
  assert.equal(run.isError, true);
  assert.equal(
    run.text,
    "A question (ask a-1) is already pending.\nAction: Wait for the owner's reply before asking again.\n(code: ask_pending)",
  );
});
