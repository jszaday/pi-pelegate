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
  assert.deepEqual(
    expansionLines({ gated: ["bash", "deploy"], ownerGated: ["deploy"], unusable: ["a b"] }),
    [
      'approval ("*"): its calls to bash, deploy wait for your answer. You need approval yourself for deploy, so approving those asks your owner first unless it gave you a run grant. Left out because their names cannot be passed to an agent: "a b".',
    ],
  );
});
