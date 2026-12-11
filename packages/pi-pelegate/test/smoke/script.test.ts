// The smoke's scripted model (scripts/smoke/script.ts). Runs by default: pure, no processes.

import assert from "node:assert/strict";
import test from "node:test";
import { SMOKE } from "../../scripts/smoke/config.ts";
import {
  decide,
  extractHaiku,
  FINAL_PREFIX,
  haiku,
  NOTED,
  WAITING,
  type ScriptMessage,
} from "../../scripts/smoke/script.ts";

const user = (text: string): ScriptMessage => ({ role: "user", content: [{ type: "text", text }] });
const toolResult = (toolName: string): ScriptMessage => ({
  role: "toolResult",
  toolName,
  content: "ok",
});
const envelope = (text: string) => `<pelegate from="child:x" kind="result">\n${text}\n</pelegate>`;

test("each relay depth delegates one level down with the next label", () => {
  for (let depth = 0; depth < SMOKE.poetDepth; depth++) {
    const [block] = decide(depth, "r", [user("go")]);
    assert.equal(block?.type, "toolCall");
    if (block?.type !== "toolCall") return;
    assert.equal(block.name, "delegate_agent");
    assert.equal(block.arguments.label, SMOKE.labels[depth + 1]);
    assert.equal(block.arguments.definition, SMOKE.definition);
  }
});

test("the poet writes a haiku signed with its run id", () => {
  const [block] = decide(SMOKE.poetDepth, "run-0123456789abcdef", [user("write")]);
  assert.deepEqual(block, { type: "text", text: haiku("run-0123456789abcdef") });
  assert.match(haiku("run-0123456789abcdef"), /\(89abcdef\)/);
  // Negative control: a different run id gives a different poem.
  assert.notEqual(haiku("a-11111111"), haiku("a-22222222"));
});

test("a relay waits after delegating, then passes the haiku up verbatim", () => {
  const poem = haiku("poet-run-1");
  assert.deepEqual(decide(1, "r", [user("go"), toolResult("delegate_agent")]), [
    { type: "text", text: WAITING },
  ]);
  const history = [user("go"), toolResult("delegate_agent"), user(envelope(poem))];
  assert.deepEqual(decide(2, "r", history), [{ type: "text", text: poem }]);
});

test("by default the root gives its final report at once and calls no stop_agent", () => {
  assert.equal(SMOKE.rootStops, false, "the real run relies on close on result");
  const poem = haiku("poet-run-1");
  const history = [user("go"), toolResult("delegate_agent"), user(envelope(poem))];
  const blocks = decide(0, "root", history);
  assert.equal(blocks.length, 1);
  assert.ok(!blocks.some((b) => b.type === "toolCall"), "no stop_agent");
  const text = blocks[0]!.type === "text" ? blocks[0]!.text : "";
  assert.ok(text.startsWith(FINAL_PREFIX), text);
  assert.equal(extractHaiku(text), poem);
});

test("with rootStops the root reports the haiku, stops its child, then gives the final report", () => {
  const poem = haiku("poet-run-1");
  const history = [user("go"), toolResult("delegate_agent"), user(envelope(poem))];
  const blocks = decide(0, "root", history, true);
  assert.deepEqual(blocks.at(-1), {
    type: "toolCall",
    name: "stop_agent",
    arguments: { agent: "relay-1" },
  });
  const final = decide(
    0,
    "root",
    [...history, { role: "assistant", content: blocks }, toolResult("stop_agent")],
    true,
  );
  assert.equal(final.length, 1);
  const text = final[0]!.type === "text" ? final[0]!.text : "";
  assert.ok(text.startsWith(FINAL_PREFIX), text);
  assert.equal(extractHaiku(text), poem);
});

test("unexpected wake-ups get a text-only reply that ends the turn", () => {
  assert.deepEqual(decide(1, "r", [user("go"), toolResult("delegate_agent"), user("a notice")]), [
    { type: "text", text: NOTED },
  ]);
  assert.deepEqual(decide(0, "r", []), [{ type: "text", text: NOTED }]);
  assert.equal(extractHaiku("HAIKU-BEGIN but no end"), undefined);
});
