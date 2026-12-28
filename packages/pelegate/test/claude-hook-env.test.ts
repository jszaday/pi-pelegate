// The launch writes the hooks' environment in core/ and the hooks read it in cli/, which the layer
// rules keep apart.

import assert from "node:assert/strict";
import test from "node:test";
import { CHILD_TURN_HOOKS_ENV, WATCH_BACKSTOP_ENV } from "../src/cli/hook.ts";
import { CHILD_HOOK_ENV } from "../src/core/claude-launch.ts";

test("the launch writes the variables the hooks read", () => {
  assert.deepEqual(CHILD_HOOK_ENV, {
    turnHooks: CHILD_TURN_HOOKS_ENV,
    watchBackstop: WATCH_BACKSTOP_ENV,
  });
});
