// A late turn and the MCP server SIGKILLed around writing its message: the settle event stays
// queued until the message is on disk (#453).

import assert from "node:assert/strict";
import test from "node:test";
import { waitFor } from "./support/wait.ts";
import { fixture, kill } from "./support/claude-child-settle-durability.ts";

for (const die of ["before-message", "after-message", "after-remove"] as const) {
  test(`a late turn is reported once when the server is killed ${die}`, async (t) => {
    const f = await fixture(t);
    const first = await f.spawnServer();
    await f.take();
    await f.stop("the answer");
    await waitFor(() => f.queues.settled.list().length === 0 && f.results().length === 1, {
      what: "the first turn to be handled",
    });
    await kill(first);
    const server = await f.spawnServer(die);
    await f.stop("one more thing");
    await f.died(server);
    const child = await f.restart();
    await f.drain(child);
    assert.equal(f.messages().length, 1);
    assert.match(f.messages()[0]!, /one more thing$/);
    assert.deepEqual(f.results(), ["the answer"]);
  });
}
