import assert from "node:assert/strict";
import { test } from "node:test";
import { expectOk, newWorld } from "../../test/support/delegation-world.ts";

test("the owner's startup claim is released before the child exists, so the child can claim the mailbox", async (t) => {
  const world = await newWorld(t);
  const attempts: string[] = [];
  world.onRun = (_terminal, params) => {
    // What the child's ChildRuntime does first: take the exclusive claim of its mailbox.
    try {
      world.w.store.claim(params.env.PELEGATE_MAILBOX!)();
      attempts.push("claimed");
    } catch (error) {
      attempts.push(`refused: ${(error as Error).message}`);
    }
  };
  expectOk(await world.svc.delegate({ definition: "scout", task: "go", label: "worker" }));
  assert.deepEqual(attempts, ["claimed"]);
});
