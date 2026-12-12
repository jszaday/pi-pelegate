import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import {
  assertJsonRoundTrip,
  makeChildToolContext,
  serviceError,
} from "@jszaday/pelegate/testing/stub-services";
import { registerOne } from "../support/pi-tool-host.ts";
import { notifyOwner } from "@jszaday/pelegate/child-tools/notify-owner";

test("notify_owner: schema has message and files and survives a JSON round trip", () => {
  const t = registerOne(notifyOwner, { ctx: makeChildToolContext().ctx });
  assert.deepEqual(t.properties(), ["message", "files"]);
  assertJsonRoundTrip(t.schema);
});

test("notify_owner: negative control, assertJsonRoundTrip rejects a pattern", () => {
  const bad = Type.Object({ message: Type.String({ pattern: "^.+$" }) });
  assert.throws(() => assertJsonRoundTrip(bad), /pattern/);
});

test("notify_owner: metadata says it does not block or need a reply", () => {
  assert.equal(notifyOwner.name, "notify_owner");
  assert.equal(notifyOwner.exposure, undefined);
  assert.match(notifyOwner.description, /does not block your assignment or require a reply/);
  assert.doesNotMatch(
    JSON.stringify([notifyOwner.description, notifyOwner.promptGuidelines]),
    /herdsman|pane|workspace|supervisor|coordinator|worktree|direct owner/i,
  );
  assert.ok(notifyOwner.promptGuidelines?.some((g) => /`files`/.test(g)));
});

test("notify_owner: success sends text and files and reports the queue", async () => {
  const h = makeChildToolContext();
  const run = await registerOne(notifyOwner, { ctx: h.ctx }).run({
    message: "Found the cause.",
    files: ["/work/notes.md"],
  });
  assert.equal(run.isError, false);
  assert.equal(run.text, "Notification queued for your owner. Continue your assignment.");
  assert.deepEqual(h.child.callsOf("notifyOwner")[0]![0], {
    text: "Found the cause.",
    files: ["/work/notes.md"],
  });
});

test("notify_owner: without files the request carries no files key", async () => {
  const h = makeChildToolContext();
  await registerOne(notifyOwner, { ctx: h.ctx }).run({ message: "Progress." });
  assert.deepEqual(h.child.callsOf("notifyOwner")[0]![0], { text: "Progress." });
});

test("notify_owner: the caller's AbortSignal reaches the child runtime", async () => {
  const h = makeChildToolContext();
  const controller = new AbortController();
  await registerOne(notifyOwner, { ctx: h.ctx }).run({ message: "Progress." }, controller.signal);
  assert.equal(h.child.callsOf("notifyOwner")[0]![1], controller.signal);
});

test("notify_owner: blank message fails before the child runtime is called", async () => {
  const h = makeChildToolContext();
  const t = registerOne(notifyOwner, { ctx: h.ctx });
  const blank = await t.run({ message: "\t" });
  assert.equal(blank.isError, true);
  assert.match(blank.text, /`message`/);
  assert.equal(h.child.callsOf("notifyOwner").length, 0);
  // Negative control: non-blank text is accepted by the same path.
  assert.equal((await t.run({ message: "Progress." })).isError, false);
});

test("notify_owner: a ServiceError is formatted with cause, action and code", async () => {
  const h = makeChildToolContext();
  h.child.fail(
    "notifyOwner",
    serviceError({
      code: "capacity",
      message: "Eight notifications are awaiting delivery.",
      action: "Continue without another notification, or wait for delivery.",
    }),
  );
  const run = await registerOne(notifyOwner, { ctx: h.ctx }).run({ message: "Again." });
  assert.equal(run.isError, true);
  assert.equal(
    run.text,
    "Eight notifications are awaiting delivery.\nAction: Continue without another notification, or wait for delivery.\n(code: capacity)",
  );
});
