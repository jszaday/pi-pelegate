import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import {
  assertJsonRoundTrip,
  makeChildToolContext,
  serviceError,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import { attachHandoff } from "@jszaday/pelegate/child-tools/attach-handoff";

const INVALID_REFS = [
  "result:Scout#1",
  "result:scout#0",
  "result:scout#01",
  "scout#1",
  "result:scout",
  "result:scout#",
  "result:scout#1x",
  "result:scout#9007199254740993",
  "result:#1",
];

test("attach_handoff: schema has refs only and survives a JSON round trip", () => {
  const t = registerOne(attachHandoff, { ctx: makeChildToolContext().ctx });
  assert.deepEqual(t.properties(), ["refs"]);
  assertJsonRoundTrip(t.schema);
});

test("attach_handoff: negative control, assertJsonRoundTrip rejects a pattern", () => {
  const bad = Type.Object({ refs: Type.Array(Type.String({ pattern: "^result:" })) });
  assert.throws(() => assertJsonRoundTrip(bad), /pattern/);
});

test("attach_handoff: metadata is sequential, direct and free of removed-role terms", () => {
  assert.equal(attachHandoff.name, "attach_handoff");
  assert.equal(attachHandoff.exposure, undefined);
  assert.equal(attachHandoff.promptGuidelines, undefined);
  assert.doesNotMatch(
    JSON.stringify([attachHandoff.description, attachHandoff.promptSnippet]),
    /herdsman|pane|workspace|supervisor|coordinator|worktree|direct owner/i,
  );
});

test("attach_handoff: valid refs reach the child runtime and are reported", async () => {
  const h = makeChildToolContext();
  h.child.setResult("attachHandoff", {
    ok: true,
    value: {
      requestId: "22222222-2222-4222-8222-222222222222",
      selected: ["result:scout#21", "result:review_1#1"],
    },
  });
  const run = await registerOne(attachHandoff, { ctx: h.ctx }).run({
    refs: ["result:scout#21", "result:review_1#1"],
  });
  assert.equal(run.isError, false);
  assert.equal(
    run.text,
    "Selected 2 result references for your eventual completion. This does not send evidence now.",
  );
  assert.deepEqual(h.child.callsOf("attachHandoff")[0]![0], {
    refs: ["result:scout#21", "result:review_1#1"],
  });
});

test("attach_handoff: an empty list is passed through and clears the selection", async () => {
  const h = makeChildToolContext();
  const run = await registerOne(attachHandoff, { ctx: h.ctx }).run({ refs: [] });
  assert.equal(run.isError, false);
  assert.equal(run.text, "Cleared the selected result references for your eventual completion.");
  assert.deepEqual(h.child.callsOf("attachHandoff")[0]![0], { refs: [] });
});

test("attach_handoff: the caller's AbortSignal reaches the child runtime", async () => {
  const h = makeChildToolContext();
  const controller = new AbortController();
  await registerOne(attachHandoff, { ctx: h.ctx }).run({ refs: [] }, controller.signal);
  assert.equal(h.child.callsOf("attachHandoff")[0]![1], controller.signal);
});

test("attach_handoff: each malformed ref is rejected before the child runtime is called", async () => {
  const h = makeChildToolContext();
  const t = registerOne(attachHandoff, { ctx: h.ctx });
  for (const ref of INVALID_REFS) {
    const run = await t.run({ refs: [ref] });
    assert.equal(run.isError, true, ref);
    assert.match(run.text, /`refs`/, ref);
    assert.match(run.text, /result:scout#21/, ref);
  }
  assert.equal(h.child.callsOf("attachHandoff").length, 0);
});

test("attach_handoff: negative control, one bad ref in a good list is named and rejected", async () => {
  const h = makeChildToolContext();
  const t = registerOne(attachHandoff, { ctx: h.ctx });
  const run = await t.run({ refs: ["result:scout#21", "result:Scout#1"] });
  assert.equal(run.isError, true);
  assert.match(run.text, /"result:Scout#1"/);
  assert.equal(h.child.callsOf("attachHandoff").length, 0);
  // The same good ref alone passes.
  assert.equal((await t.run({ refs: ["result:scout#21"] })).isError, false);
});

test("attach_handoff: a repeated ref is rejected", async () => {
  const h = makeChildToolContext();
  const run = await registerOne(attachHandoff, { ctx: h.ctx }).run({
    refs: ["result:scout#1", "result:scout#1"],
  });
  assert.equal(run.isError, true);
  assert.match(run.text, /at most once/);
  assert.equal(h.child.callsOf("attachHandoff").length, 0);
});

test("attach_handoff: a ServiceError is formatted with cause, action and code", async () => {
  const h = makeChildToolContext();
  h.child.fail(
    "attachHandoff",
    serviceError({
      code: "not_found",
      message: 'No result "result:scout#9" exists for this assignment.',
      action: "Use a result reference from your owner's list.",
    }),
  );
  const run = await registerOne(attachHandoff, { ctx: h.ctx }).run({ refs: ["result:scout#9"] });
  assert.equal(run.isError, true);
  assert.equal(
    run.text,
    'No result "result:scout#9" exists for this assignment.\nAction: Use a result reference from your owner\'s list.\n(code: not_found)',
  );
});
