// Child-root decisions that are pure functions of their inputs.

import assert from "node:assert/strict";
import test from "node:test";
import { ownerToolsAllowed } from "@jszaday/pelegate/runtime/owner-side";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";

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
