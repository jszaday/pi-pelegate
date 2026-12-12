import assert from "node:assert/strict";
import test from "node:test";
import { EventView, plain } from "./freehand-owner-view.ts";

test("text deltas stream under one marker; a tool call ends the paragraph", () => {
  const view = new EventView();
  assert.equal(view.render({ type: "text", delta: "Hel" }), "\n◆ Hel");
  assert.equal(view.render({ type: "text", delta: "lo" }), "lo");
  assert.match(view.render({ type: "tool_start", args: { command: "ls" } }), /\$ ls/);
  assert.equal(view.render({ type: "text", delta: "x" }), "\n◆ x");
});

test("a pelegate envelope in a user message is labelled, and a mid-turn read is marked", () => {
  const view = new EventView();
  const out = view.render({
    type: "user",
    text: '<pelegate from="kid" kind="result">done</pelegate>',
    queued: true,
  });
  assert.match(out, /── pelegate \(read mid-turn\):/);
  assert.match(view.render({ type: "user", text: "hi" }), /── you:/);
});

test("busy follows hello, user and idle events", () => {
  const view = new EventView();
  view.render({ type: "hello", state: { busy: true } });
  assert.equal(view.busy, true);
  view.render({ type: "idle" });
  assert.equal(view.busy, false);
  view.render({ type: "user", text: "x" });
  assert.equal(view.busy, true);
});

test("control characters from the model or a tool never reach the terminal", () => {
  const view = new EventView();
  const evil = "a\u001b]7501;status\u0007b\u009bc";
  assert.doesNotMatch(view.render({ type: "tool_end", output: evil }), /[^\P{Cc}\n\t]/u);
  assert.doesNotMatch(view.render({ type: "text", delta: evil }), /[^\P{Cc}\n\t]/u);
  assert.equal(plain("a\n\tb\u001bc"), "a b c");
});

test("unknown events show nothing", () => {
  assert.equal(new EventView().render({ type: "external" }), "");
});
