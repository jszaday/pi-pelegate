// Child-root decisions that are pure functions of their inputs.

import assert from "node:assert/strict";
import test from "node:test";
import { launchModel, ownerToolsAllowed } from "../src/runtime/child-root.ts";
import { DEFAULTS } from "../src/settings/schema.ts";

test("owner tools follow the owner's bootstrap depth, never a fallback (R19)", () => {
  const max = DEFAULTS.delegation.maxAgentDepth;
  assert.deepEqual(ownerToolsAllowed({ depth: max - 1 }, DEFAULTS), { allowed: true });
  assert.deepEqual(ownerToolsAllowed({ depth: max }, DEFAULTS), { allowed: false });
  const missing = ownerToolsAllowed(undefined, DEFAULTS);
  assert.equal(missing.allowed, false, "no bootstrap: fail closed");
  assert.match(
    missing.problem ?? "",
    /bootstrap.*may not delegate.*stop this agent and start it again/,
  );
});

test("the launch model is the last --model in argv, in either spelling", () => {
  assert.equal(launchModel(["pi", "--model", "a/b", "--x"]), "a/b");
  assert.equal(launchModel(["pi", "--model=a/b", "--model", "c/d"]), "c/d");
  assert.equal(launchModel(["pi", "--model"]), undefined);
  assert.equal(launchModel(["pi"]), undefined);
});
