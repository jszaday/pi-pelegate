// An interrupt that meets a Stop settle already queued: the child runtime over the real Claude
// session, without the hold that `pelegate mcp` adds, so that only the session's own report counts.
// The outcome is the one a pi child has when its run ends with an interrupt pending (#478).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ClaudeChildSession } from "../src/adapters/claude-child-session.ts";
import { openClaudeQueues } from "../src/adapters/claude-queue.ts";
import type { OwnerMessageRecord } from "../src/ports/records.ts";
import { fixture } from "./support/child-runtime-fixture.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { CapturingLogger } from "./support/service-harness.ts";

async function child(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pelegate-race-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mailboxRoot = join(root, "mailboxes");
  const mailbox = join(mailboxRoot, "a".repeat(32));
  mkdirSync(mailbox, { recursive: true });
  const queues = openClaudeQueues(mailboxRoot, mailbox);
  const turn = { running: false, ended: 0 };
  const session = new ClaudeChildSession({
    sessionId: "child-session",
    queues,
    clock: new FakeClock(1000),
    logger: new CapturingLogger(),
    turnRunning: () => turn.running,
    endTurn: () => {
      turn.ended++;
      turn.running = false;
    },
  });
  t.after(() => session.dispose());
  session.open();
  const fx = await fixture(t, { session: session as never });
  /** Takes what is queued, as the hooks do. */
  const take = () =>
    queues.injections.list().map((entry) => {
      queues.injections.remove(entry.name);
      return entry.value.text;
    });
  assert.equal(take().length, 1, "the first request");
  /** `hook stop` recorded the end of a turn; the server has not read it yet. */
  const stopped = (finalText: string) =>
    queues.settled.append({ sessionId: "child-session", stopHookActive: false, at: 1, finalText });
  const interrupt = async (text: string) => {
    await fx.send.interrupt(fx.firstRequest, text);
    await fx.rt.poll();
    await fx.rt.whenIdle();
    session.poll(); // the next scheduled read
    await fx.rt.whenIdle();
  };
  const answer = async (finalText: string) => {
    stopped(finalText);
    session.poll();
    await fx.rt.whenIdle();
  };
  return { fx, session, turn, take, stopped, interrupt, answer };
}

for (const running of [false, true]) {
  const when = running ? "a later turn is marked running" : "no turn is marked running";
  test(`an interrupt behind a queued settle sends its text as the next turn when ${when}`, async (t) => {
    const c = await child(t);
    c.stopped("made without the correction");
    c.turn.running = running;
    await c.interrupt("do this instead");
    assert.equal(c.fx.results().length, 0, "the old report does not answer the request");
    const texts = c.take();
    assert.equal(texts.length, 1);
    assert.match(texts[0]!, /do this instead/);
    assert.equal(c.turn.ended, running ? 1 : 0, "a stopped turn is recorded as ended");
    await c.answer("corrected");
    assert.deepEqual(
      c.fx.results().map((r) => [r.outcome, r.text]),
      [["completed", "corrected"]],
    );
  });
}

test("a second interrupt behind a queued settle, the first one's text already sent", async (t) => {
  const c = await child(t);
  await c.interrupt("first correction"); // nothing queued: the aborted settle sends it
  assert.match(c.take().join(), /first correction/);
  c.stopped("made without the second correction");
  await c.interrupt("second correction");
  assert.equal(c.fx.results().length, 0);
  assert.match(c.take().join(), /second correction/);
  await c.answer("corrected");
  assert.deepEqual(
    c.fx.results().map((r) => r.text),
    ["corrected"],
  );
});

test("a queued settle whose interrupt text cannot be sent keeps its report and tells the owner", async (t) => {
  const c = await child(t);
  c.stopped("made without the correction");
  c.session.sendUserMessage = () => {
    throw new Error("cannot queue");
  };
  await c.interrupt("do this instead");
  const { childRetryMs, resultWriteMaxAttempts } = c.fx.rt.effectiveSettings().mailbox;
  await c.fx.w.clock.advanceAsync(childRetryMs * (resultWriteMaxAttempts + 1));
  await c.fx.rt.whenIdle();
  assert.deepEqual(
    c.fx.results().map((r) => [r.outcome, r.text]),
    [["completed", "made without the correction"]],
  );
  const notices = c.fx.owner() as OwnerMessageRecord[];
  assert.match(notices.at(-1)!.text, /interrupt was not applied/);
});
