import assert from "node:assert/strict";
import test from "node:test";
import { expansionLines } from "./approval.ts";

test('expansionLines: what "*" became, each part only when it applies', () => {
  assert.deepEqual(expansionLines(undefined), []);
  assert.deepEqual(expansionLines({ gated: ["bash", "edit"], ownerGated: [], unusable: [] }), [
    'approval ("*"): its calls to bash, edit wait for your answer.',
  ]);
  assert.deepEqual(expansionLines({ gated: [], ownerGated: [], unusable: [] }), [
    'approval ("*"): no tool is gated.',
  ]);
  assert.deepEqual(expansionLines({ gated: ["bash"], ownerGated: ["deploy"], unusable: ["a b"] }), [
    'approval ("*"): its calls to bash wait for your answer. Left out because you need approval for them yourself: deploy. Left out because their names cannot be passed to an agent: "a b".',
  ]);
});
