// An owner's interrupt that a restarted MCP server finds behind a queued settle, or that the server
// was SIGKILLed before sending: one result for the request (#453).

import assert from "node:assert/strict";
import test from "node:test";
import { waitFor } from "./support/wait.ts";
import {
  SESSION,
  fixture,
  kill,
  passes,
  endedAndInterrupted,
  failSends,
  queued,
} from "./support/claude-child-settle-durability.ts";

/** The turn that takes the correction ends, and its report is the only result. */
async function corrected(
  f: Awaited<ReturnType<typeof fixture>>,
  child: ReturnType<Awaited<ReturnType<typeof fixture>>["open"]>,
): Promise<void> {
  assert.equal(queued(f).filter((text) => text.includes("do this instead")).length, 1);
  await f.take();
  await f.stop("corrected");
  await f.drain(child);
  assert.deepEqual(f.results(), ["corrected"]);
}

test("an interrupt behind a settle still being handled: one result, from the correction", async (t) => {
  const f = await fixture(t);
  await endedAndInterrupted(f);
  const recover = failSends(t);
  const child = await f.restart();
  await passes(f, child, 3);
  f.queues.marks.noteTurnStarted(f.w.clock.now());
  await f.stop("also without the correction");
  f.queues.marks.noteTurnStarted(f.w.clock.now() + 1);
  await f.interrupt("do this instead");
  await child.runtime.poll();
  recover();
  await f.drain(child);
  assert.deepEqual(f.results(), []);
  await f.take();
  await f.stop("corrected");
  await f.drain(child);
  assert.deepEqual(f.results(), ["corrected"]);
});

for (const unmarkedEnd of [false, true]) {
  const when = unmarkedEnd ? "of the same turn, its end not recorded" : "with a later turn running";
  test(`an interrupt at startup behind a queued settle ${when}: one result`, async (t) => {
    const f = await fixture(t);
    await kill(await f.spawnServer());
    await f.take();
    if (unmarkedEnd)
      f.queues.settled.append({
        sessionId: SESSION,
        requestId: f.requestId,
        finalText: "made without the correction",
        stopHookActive: false,
        at: f.w.clock.now() + 1,
      });
    else {
      await f.stop("made without the correction");
      f.queues.marks.noteTurnStarted(f.w.clock.now() + 1);
    }
    await f.interrupt("do this instead");
    const child = await f.restart();
    await f.drain(child);
    assert.deepEqual(f.results(), []);
    await corrected(f, child);
  });
}

test("a kill after abort() handed out the queued settle and before the text was sent", async (t) => {
  const f = await fixture(t);
  await kill(await f.spawnServer());
  await f.take();
  const server = await f.spawnServer("send");
  f.queues.settled.append({
    sessionId: SESSION,
    requestId: f.requestId,
    finalText: "made without the correction",
    stopHookActive: false,
    at: f.w.clock.now() + 1,
  });
  await f.interrupt("do this instead");
  await f.died(server);
  assert.deepEqual(f.results(), [], "setup: nothing was written yet");
  const child = await f.restart();
  await f.drain(child);
  await waitFor(() => f.messages().length === 1, {
    what: "the dropped interrupt's notice",
  });
  assert.deepEqual(f.results(), ["made without the correction"]);
  assert.match(f.messages()[0]!, /restarted while your interrupt was pending/);
});
