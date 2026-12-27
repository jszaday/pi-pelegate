import assert from "node:assert/strict";
import test from "node:test";
import { waitFor } from "./wait.ts";

test("waitFor resolves once the condition turns true", async () => {
  let calls = 0;
  await waitFor(() => ++calls >= 4, { what: "the counter to reach 4", intervalMs: 1 });
  assert.equal(calls, 4);
});

test("waitFor resolves at once when the condition is already true", async () => {
  let calls = 0;
  await waitFor(() => (calls++, true), { what: "an already-true condition" });
  assert.equal(calls, 1);
});

test("waitFor accepts an async condition", async () => {
  let calls = 0;
  await waitFor(async () => ++calls >= 3, { what: "an async counter", intervalMs: 1 });
  assert.equal(calls, 3);
});

test("waitFor rejects a never-true condition naming what, the guard and how to raise it", async () => {
  await assert.rejects(
    waitFor(() => false, { what: "the moon to rise", hangGuardMs: 20, intervalMs: 1 }),
    (err: Error) => {
      assert.match(err.message, /waiting for the moon to rise/);
      assert.match(err.message, /20 ms is a hang guard, not a timing assertion/);
      assert.match(err.message, /hangGuardMs/);
      return true;
    },
  );
});

test("waitFor rejects a never-true async condition", async () => {
  await assert.rejects(
    waitFor(async () => false, { what: "an async never", hangGuardMs: 20, intervalMs: 1 }),
    /an async never/,
  );
});

test("waitFor propagates an error thrown by the condition", async () => {
  await assert.rejects(
    waitFor(
      () => {
        throw new Error("probe broke");
      },
      { what: "a broken probe" },
    ),
    /probe broke/,
  );
});
