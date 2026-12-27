import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { CapturingLogger } from "../../test/support/service-harness.ts";
import { ClaudeChildSession } from "./claude-child-session.ts";
import { openClaudeQueues } from "./claude-queue.ts";

function make(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pelegate-durability-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mailboxRoot = join(root, "mailboxes");
  const mailbox = join(mailboxRoot, "a".repeat(32));
  mkdirSync(mailbox, { recursive: true });
  const queues = openClaudeQueues(mailboxRoot, mailbox);
  const clock = new FakeClock(1000);
  const logger = new CapturingLogger();
  const session = new ClaudeChildSession({ sessionId: "sid", queues, clock, logger });
  t.after(() => session.dispose());
  session.open();
  const append = (finalText: string) =>
    queues.settled.append({ sessionId: "sid", stopHookActive: false, at: 1, finalText });
  return { session, queues, clock, logger, append };
}

test("an event is handed out once, stays queued until resolved, and holds back later ones", async (t) => {
  const { session, queues, clock, append } = make(t);
  const seen: [string | undefined, string | undefined][] = [];
  const resolves: ((durable: boolean) => void)[] = [];
  session.onSettled((info, kept) => {
    seen.push([info.finalText, kept?.id]);
    return new Promise<boolean>((resolve) => resolves.push(resolve));
  });
  const name = append("one");
  append("two");
  await clock.advanceAsync(1000);
  assert.deepEqual(seen, [["one", name.slice(11, -5)]]);
  assert.equal(queues.settled.list().length, 2);
  resolves[0]!(true);
  await clock.advanceAsync(0);
  assert.deepEqual(
    seen.map(([text]) => text),
    ["one", "two"],
  );
  assert.equal(queues.settled.list().length, 1);
});

test("retries follow the given delay and attempts", async (t) => {
  const { queues, clock, logger, append } = make(t);
  const session = new ClaudeChildSession({
    sessionId: "sid",
    queues,
    clock,
    logger,
    retry: () => ({ delayMs: 1000, attempts: 3 }),
  });
  t.after(() => session.dispose());
  session.open();
  let calls = 0;
  session.onSettled(() => {
    calls++;
    return Promise.resolve(false);
  });
  append("bad");
  await clock.advanceAsync(750);
  assert.equal(calls, 1);
  await clock.advanceAsync(5000);
  assert.equal(calls, 3);
  assert.equal(queues.settled.list().length, 0);
});

test("a listener that keeps resolving false is retried in order, then dropped", async (t) => {
  const { session, queues, clock, logger, append } = make(t);
  const seen: string[] = [];
  const ids = new Set<string>();
  session.onSettled((info, kept) => {
    seen.push(info.finalText!);
    ids.add(kept!.id);
    return Promise.resolve(info.finalText !== "bad");
  });
  append("bad");
  append("good");
  for (let i = 0; i < 10; i++) await clock.advanceAsync(250);
  assert.deepEqual(seen, ["bad", "bad", "bad", "bad", "bad", "good"]);
  assert.equal(ids.size, 2, "a repeat keeps its id");
  assert.equal(queues.settled.list().length, 0);
  assert.ok(logger.at("error").some((l) => /dropping a settle event.*Action:/.test(l.message)));
});
