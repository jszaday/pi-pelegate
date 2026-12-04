import assert from "node:assert/strict";
import { test } from "node:test";
import { fail, markRetryAttempted, OperationError } from "./errors.ts";

test("fail throws an OperationError with defaults and given options", () => {
  assert.throws(
    () =>
      fail("agent_busy", "busy", "send", {
        nextAction: "retry later",
        ids: { pane: "p1" },
      }),
    (error: unknown) => {
      assert.ok(error instanceof OperationError);
      assert.equal(error.message, "busy");
      assert.deepEqual(error.detail, {
        category: "agent_busy",
        message: "busy",
        operation: "send",
        rollbackOccurred: false,
        retryAttempted: false,
        nextAction: "retry later",
        ids: { pane: "p1" },
      });
      return true;
    },
  );
});

test("markRetryAttempted flags OperationError only", () => {
  let caught: unknown;
  try {
    fail("internal_failure", "x", "op");
  } catch (error) {
    caught = error;
  }
  markRetryAttempted(caught);
  assert.equal((caught as OperationError).detail.retryAttempted, true);
  const plain = new Error("plain");
  markRetryAttempted(plain);
  markRetryAttempted("not an error");
  assert.equal("detail" in plain, false);
});
