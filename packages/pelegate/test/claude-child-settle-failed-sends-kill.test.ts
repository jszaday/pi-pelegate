// Every send of the interrupt's text fails and the MCP server is SIGKILLed before the result is
// written (#453). On its own because the server process waits through real retry delays.

import assert from "node:assert/strict";
import test from "node:test";
import { fixture, endedAndInterrupted } from "./support/claude-child-settle-durability.ts";

test("an ended turn is kept until its result is written after every send failed", async (t) => {
  const f = await fixture(t);
  await endedAndInterrupted(f);
  await f.died(await f.spawnServer("before-result", true));
  assert.deepEqual(f.results(), [], "setup: nothing was written yet");
  const child = await f.restart();
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer"]);
  assert.match(f.messages().join(), /interrupt was not applied/);
  assert.equal(f.w.store.readState(f.mailbox)!.completedRequestId, f.requestId);
});
