import assert from "node:assert/strict";
import test from "node:test";
import { approvalState, expansionLines } from "./approval.ts";

test("approvalState: the time left, and expired from the deadline on", () => {
  const pending = { id: "a1", tool: "bash", expiresAt: 185_000 };
  const text = (now: number) => approvalState(pending, now);
  assert.equal(text(0), "awaiting-approval: bash (approval a1, 3m 05s left)");
  assert.equal(text(184_999), "awaiting-approval: bash (approval a1, 1s left)");
  assert.equal(text(185_000), "awaiting-approval: bash (approval a1, expired)");
});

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
