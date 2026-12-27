// A finished turn and the MCP server SIGKILLed around writing its result: the settle event stays
// queued until the result is on disk (#453). The server is then restarted in this process.

import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./support/claude-child-settle-durability.ts";

for (const die of ["before-result", "after-result", "after-state", "after-remove"] as const) {
  test(`a finished turn becomes one result when the server is killed ${die}`, async (t) => {
    const f = await fixture(t);
    const server = await f.spawnServer(die);
    await f.take();
    await f.stop("the answer");
    await f.died(server);
    const child = await f.restart();
    await f.drain(child);
    assert.deepEqual(f.results(), ["the answer"]);
    assert.deepEqual(f.messages(), [], "the result is not reported again as a late turn");
    assert.equal(f.w.store.readState(f.mailbox)!.completedRequestId, f.requestId);
  });
}

test("two turns queued when the server dies keep their order", async (t) => {
  const f = await fixture(t);
  const server = await f.spawnServer("before-result");
  await f.take();
  await f.stop("first");
  await f.died(server);
  await f.stop("second");
  const child = await f.restart();
  await f.drain(child);
  assert.deepEqual(f.results(), ["first"]);
  assert.equal(f.messages().length, 1);
  assert.match(f.messages()[0]!, /second$/);
});
