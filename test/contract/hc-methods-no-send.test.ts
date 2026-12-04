// Contract guard: pelegate never calls hc's `terminal.send`. The mailbox is the only message path
// to a child (FM-10), so a message sent through hc would bypass the durable, acknowledged record.

import assert from "node:assert/strict";
import test from "node:test";
import { HC_METHODS } from "../../src/backend/hc-methods.ts";

test("HC_METHODS does not include terminal.send (FM-10: the mailbox is the only message path)", () => {
  const methods: readonly string[] = [...HC_METHODS];
  assert.ok(
    !methods.includes("terminal.send"),
    "HC_METHODS lists terminal.send. The mailbox is the only message path to a child (FM-10), so hc's terminal.send must never be used. Remove terminal.send from the client's method table in src/backend/hc-methods.ts and send the message through the mailbox instead.",
  );
});
