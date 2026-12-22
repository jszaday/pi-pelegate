import assert from "node:assert/strict";
import { test } from "node:test";
import { expectOk, newWorld, SCOPE_ID } from "./delegation-world.ts";

test("assertClean fails when a pelegate terminal is left behind (negative control)", async (t) => {
  const world = await newWorld(t);
  await world.seed({ label: "left" });
  await assert.rejects(() => world.assertClean(), /no pelegate terminal may remain/);
});

test("the scripted child writes the startup outcome the owner reads", async (t) => {
  const world = await newWorld(t);
  const out = await world.svc.delegate({ definition: "scout", task: "go" });
  const value = expectOk(out);
  const startup = world.w.store.readStartup(world.w.store.locate(SCOPE_ID, value.label));
  assert.equal(startup?.status, "ready");
  assert.equal(startup?.runId, value.runId);
});
