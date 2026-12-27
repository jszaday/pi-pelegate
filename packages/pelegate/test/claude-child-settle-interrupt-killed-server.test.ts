// A turn that ended with the owner's interrupt still pending, across a server that was SIGKILLed:
// its settle event stays queued until the text is sent or the result is written (#453).

import assert from "node:assert/strict";
import test from "node:test";
import { waitFor } from "./support/wait.ts";
import {
  fixture,
  passes,
  endedAndInterrupted,
  failSends,
} from "./support/claude-child-settle-durability.ts";

test("an ended turn is kept while the interrupt's text is unsent and the server dies", async (t) => {
  const f = await fixture(t);
  await endedAndInterrupted(f);
  await f.died(await f.spawnServer("send-retry", true));
  assert.ok(f.w.store.readState(f.mailbox)!.pendingInterrupt, "setup: the text is still owed");
  assert.deepEqual(f.results(), [], "setup: nothing was written yet");
  const child = await f.restart();
  await f.drain(child);
  await waitFor(() => f.messages().length === 1, {
    what: "the dropped interrupt's notice",
  });
  assert.deepEqual(f.results(), ["the answer"]);
  assert.match(f.messages()[0]!, /restarted while your interrupt was pending/);
  assert.equal(f.w.store.readState(f.mailbox)!.completedRequestId, f.requestId);
});

test("after every send failed, the ended turn's result is written once and its event removed", async (t) => {
  const f = await fixture(t);
  await endedAndInterrupted(f);
  failSends(t);
  const child = await f.restart();
  await passes(f, child, f.w.settings.mailbox.resultWriteMaxAttempts + 2);
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer"]);
  assert.equal(f.messages().length, 1);
});

test("once the interrupt's text is sent, the ended turn's event is removed without a result", async (t) => {
  const f = await fixture(t);
  await endedAndInterrupted(f);
  const recover = failSends(t);
  const child = await f.restart();
  await passes(f, child, 3);
  assert.equal(f.queues.settled.list().length, 1, "kept while the text is unsent");
  recover();
  await f.drain(child);
  assert.deepEqual(f.results(), []);
  await f.take();
  await f.stop("after the interrupt");
  await f.drain(child);
  assert.deepEqual(f.results(), ["after the interrupt"]);
});

test("an aborted turn takes the ended turn's place, so its event is not kept", async (t) => {
  const f = await fixture(t);
  await endedAndInterrupted(f);
  failSends(t);
  const child = await f.restart();
  await passes(f, child, 3);
  assert.equal(f.queues.settled.list().length, 1, "setup: kept while the text is unsent");
  // Another turn runs and the owner interrupts it, which reports it as aborted.
  f.queues.marks.noteTurnStarted(f.w.clock.now());
  await f.interrupt("no, do that");
  await passes(f, child, 3);
  assert.equal(f.queues.settled.list().length, 0);
  assert.deepEqual(f.results(), []);
});
