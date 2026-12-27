import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { CapturingLogger } from "../../test/support/service-harness.ts";
import type { SettledInfo } from "../ports/runtime.ts";
import { blockStopOnInjections } from "../cli/child-hook.ts";
import { ClaudeChildSession } from "./claude-child-session.ts";
import { openClaudeQueues } from "./claude-queue.ts";

function make(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pelegate-session-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mailboxRoot = join(root, "mailboxes");
  const mailbox = join(mailboxRoot, "a".repeat(32));
  mkdirSync(mailbox, { recursive: true });
  const queues = openClaudeQueues(mailboxRoot, mailbox);
  const clock = new FakeClock(1000);
  const logger = new CapturingLogger();
  const session = new ClaudeChildSession({ sessionId: "sid", queues, clock, logger });
  t.after(() => session.dispose());
  return { session, queues, clock, logger };
}

test("sendUserMessage queues the text with its mode and makes the session busy", (t) => {
  const { session, queues } = make(t);
  assert.equal(session.isIdle(), true);
  session.sendUserMessage("do it", "prompt");
  session.sendUserMessage("also this", "steer");
  assert.equal(session.isIdle(), false);
  assert.deepEqual(
    queues.injections.list().map((e) => [e.value.text, e.value.mode, e.value.at]),
    [
      ["do it", "prompt", 1000],
      ["also this", "steer", 1000],
    ],
  );
});

test("a failed write leaves the session idle and throws to the runtime for retry", (t) => {
  const { session, queues } = make(t);
  const mailbox = join(queues.injections.directory, "..");
  rmSync(mailbox, { recursive: true, force: true });
  writeFileSync(mailbox, ""); // a file where the mailbox directory was: no write can succeed
  assert.throws(() => session.sendUserMessage("x", "prompt"));
  assert.equal(session.isIdle(), true);
});

test("a settled event becomes one onSettled with the final text and idles the session", (t) => {
  const { session, queues, clock } = make(t);
  session.open();
  const seen: { info: SettledInfo; idle: boolean }[] = [];
  session.onSettled((info) => seen.push({ info, idle: session.isIdle() }));
  session.sendUserMessage("work", "prompt");
  queues.settled.append({ sessionId: "sid", stopHookActive: false, at: 1, finalText: "result" });
  clock.advance(250);
  assert.deepEqual(seen, [{ info: { aborted: false, finalText: "result" }, idle: true }]);
  assert.equal(queues.settled.list().length, 0);
  clock.advance(1000);
  assert.equal(seen.length, 1, "a consumed event is not replayed");
});

test("events arriving before a listener subscribes are kept for it", (t) => {
  const { session, queues, clock } = make(t);
  session.open();
  queues.settled.append({ sessionId: "sid", stopHookActive: false, at: 1, finalText: "early" });
  clock.advance(500);
  assert.equal(queues.settled.list().length, 1);
  const texts: (string | undefined)[] = [];
  session.onSettled((info) => texts.push(info.finalText));
  clock.advance(250);
  assert.deepEqual(texts, ["early"]);
});

test("open() keeps unread injections, and settles for delivery", (t) => {
  const { session, queues, clock } = make(t);
  queues.injections.append({ text: "unread", mode: "prompt", at: 1 });
  queues.settled.append({
    sessionId: "old",
    stopHookActive: false,
    at: 1,
    finalText: "gap",
  });
  session.open();
  assert.equal(queues.injections.list().length, 1);
  assert.equal(queues.settled.list().length, 1, "a Stop written while the server was down stays");
  const texts: (string | undefined)[] = [];
  session.onSettled((info) => texts.push(info.finalText));
  clock.advance(250);
  assert.deepEqual(texts, ["gap"]);
  assert.equal(queues.settled.list().length, 0);
});

test("a throwing listener keeps the event for a retry, which delivers it once it works", (t) => {
  const { session, queues, clock, logger } = make(t);
  session.open();
  let fail = true;
  const texts: (string | undefined)[] = [];
  session.onSettled((info) => {
    if (fail) throw new Error("boom");
    texts.push(info.finalText);
  });
  queues.settled.append({ sessionId: "sid", stopHookActive: false, at: 1, finalText: "r" });
  clock.advance(250);
  assert.ok(logger.lines.some((l) => /listener threw/.test(l.message)));
  assert.equal(queues.settled.list().length, 1, "not lost");
  assert.equal(session.isIdle(), true);
  fail = false;
  clock.advance(250);
  assert.deepEqual(texts, ["r"]);
  assert.equal(queues.settled.list().length, 0);
});

test("a listener that always throws is dropped after the attempt cap, with an error", (t) => {
  const { session, queues, clock, logger } = make(t);
  session.open();
  session.onSettled(() => {
    throw new Error("boom");
  });
  queues.settled.append({ sessionId: "sid", stopHookActive: false, at: 1, finalText: "r" });
  for (let i = 0; i < 10; i++) clock.advance(250);
  assert.equal(queues.settled.list().length, 0);
  assert.ok(logger.lines.some((l) => /dropping a settle event/.test(l.message)));
});

test("unknowns are reported as unknown, and the session id is the one launched", (t) => {
  const { session } = make(t);
  assert.equal(session.sessionId(), "sid");
  assert.equal(session.sessionFile(), undefined);
  assert.equal(session.model(), undefined);
  assert.equal(session.contextUsage(), undefined);
  session.abort();
  session.appendEntry("x", {});
});

test("abort reports one aborted settle and idles the session", (t) => {
  const { session } = make(t);
  const seen: SettledInfo[] = [];
  session.onSettled((info) => seen.push(info));
  session.sendUserMessage("work", "prompt");
  assert.equal(session.isIdle(), false);
  session.abort();
  assert.deepEqual(seen, [{ aborted: true }]);
  assert.equal(session.isIdle(), true);
});

test("abort on an idle session is a no-op, and a repeated abort settles once", (t) => {
  const { session } = make(t);
  const seen: SettledInfo[] = [];
  session.onSettled((info) => seen.push(info));
  session.abort();
  assert.deepEqual(seen, []);
  session.sendUserMessage("work", "prompt");
  session.abort();
  session.abort();
  assert.deepEqual(seen, [{ aborted: true }]);
});

test("abort survives a throwing listener and still reaches the others", (t) => {
  const { session, logger } = make(t);
  const seen: SettledInfo[] = [];
  session.onSettled(() => {
    throw new Error("boom");
  });
  session.onSettled((info) => seen.push(info));
  session.sendUserMessage("work", "prompt");
  session.abort();
  assert.deepEqual(seen, [{ aborted: true }]);
  assert.equal(logger.at("error").length, 1);
});

test("after abort the continuation is queued like any other text", (t) => {
  const { session, queues } = make(t);
  session.sendUserMessage("work", "prompt");
  session.abort();
  session.sendUserMessage("continue", "prompt");
  assert.deepEqual(queuedTexts(queues), ["work", "continue"]);
  assert.equal(session.isIdle(), false);
});

test("abort records the interrupted turn as ended; idle, it records nothing", (t) => {
  const { queues, clock, logger } = make(t);
  let running = false;
  let ended = 0;
  const session = new ClaudeChildSession({
    sessionId: "sid",
    queues,
    clock,
    logger,
    turnRunning: () => running,
    endTurn: () => {
      ended++;
      running = false;
    },
  });
  session.abort();
  assert.equal(ended, 0);
  running = true;
  session.abort();
  assert.equal(ended, 1);
  assert.equal(session.isIdle(), true);
});

test("a turn end that cannot be recorded is warned about and does not stop the abort", (t) => {
  const { queues, clock, logger } = make(t);
  const session = new ClaudeChildSession({
    sessionId: "sid",
    queues,
    clock,
    logger,
    endTurn: () => {
      throw new Error("disk full");
    },
  });
  const seen: SettledInfo[] = [];
  session.onSettled((info) => seen.push(info));
  session.sendUserMessage("work", "prompt");
  session.abort();
  assert.deepEqual(seen, [{ aborted: true }]);
  assert.match(logger.at("warn")[0]!.message, /could not record .* Action:/);
});

test("open() with takeOver calls it in place of emptying the injections", (t) => {
  const { queues, clock, logger } = make(t);
  let taken = 0;
  const session = new ClaudeChildSession({
    sessionId: "sid",
    queues,
    clock,
    logger,
    takeOver: () => taken++,
  });
  t.after(() => session.dispose());
  queues.injections.append({ text: "kept", mode: "prompt", at: 1 });
  session.open();
  session.open();
  assert.equal(taken, 1);
  assert.equal(queues.injections.list().length, 1);
});

test("settledAt is the recorded turn end; an interrupt has none", (t) => {
  const { session, queues, clock } = make(t);
  session.open();
  session.onSettled(() => {});
  assert.equal(session.settledAt(), undefined);
  queues.settled.append({
    sessionId: "sid",
    stopHookActive: false,
    at: 7,
    finalText: "a",
  });
  clock.advance(250);
  assert.equal(session.settledAt(), 7);
  session.sendUserMessage("more", "prompt");
  session.abort();
  assert.equal(session.settledAt(), undefined);
  queues.settled.append({
    sessionId: "sid",
    stopHookActive: false,
    at: 9,
    finalText: "b",
  });
  clock.advance(250);
  assert.equal(session.settledAt(), 9);
});

const queuedTexts = (queues: ReturnType<typeof make>["queues"]) =>
  queues.injections.list().map((e) => e.value.text);

test("a record already queued is not queued again, also by a later server", (t) => {
  const { session, queues, clock, logger } = make(t);
  session.sendUserMessage("request text", "prompt", "record-1");
  session.sendUserMessage("request text", "prompt", "record-1");
  const restarted = new ClaudeChildSession({ sessionId: "sid", queues, clock, logger });
  restarted.sendUserMessage("request text", "prompt", "record-1");
  assert.deepEqual(queuedTexts(queues), ["request text"]);
  assert.equal(restarted.isIdle(), false);
});

test("two records with the same text are both queued, while queued or in flight", (t) => {
  const { session, queues } = make(t);
  session.sendUserMessage("run the tests again", "steer", "record-1");
  session.sendUserMessage("run the tests again", "steer", "record-2");
  assert.equal(queuedTexts(queues).length, 2);
  blockStopOnInjections({
    source: queues.injections,
    deliveryId: "abc",
    at: 1,
    recordTurnEnded: () => {},
    out: () => {},
    err: () => {},
  });
  session.sendUserMessage("run the tests again", "steer", "record-3");
  session.sendUserMessage("run the tests again", "steer", "record-1");
  assert.deepEqual(queuedTexts(queues), ["run the tests again"], "record-1 is still in flight");
});

test(
  "an entry that cannot be read does not suppress a record",
  { skip: process.getuid?.() === 0 ? "root ignores file modes" : false },
  (t) => {
    const { session, queues } = make(t);
    const name = queues.injections.append({ text: "OTHER", mode: "steer", at: 1 });
    const path = join(queues.injections.directory, name);
    chmodSync(path, 0);
    session.sendUserMessage("kept", "steer", "record-1");
    chmodSync(path, 0o600);
    assert.deepEqual(queuedTexts(queues), ["OTHER", "kept"]);
  },
);

test("an entry without a record id never suppresses another", (t) => {
  const { session, queues } = make(t);
  session.sendUserMessage("same", "prompt");
  session.sendUserMessage("same", "prompt");
  session.sendUserMessage("same", "prompt", "record-1");
  assert.equal(queuedTexts(queues).length, 3);
});

test("a turn the hooks report makes the session busy, and abort closes it once", (t) => {
  const { queues, clock, logger } = make(t);
  let running = false;
  const session = new ClaudeChildSession({
    sessionId: "sid",
    queues,
    clock,
    logger,
    turnRunning: () => running,
    endTurn: () => (running = false),
  });
  const settles: boolean[] = [];
  session.onSettled((info) => settles.push(info.aborted));
  session.abort();
  assert.deepEqual(settles, [], "control: idle, so nothing to abort");
  running = true;
  assert.equal(session.isIdle(), false);
  session.abort();
  session.abort();
  assert.deepEqual(settles, [true]);
  assert.equal(session.isIdle(), true);
});

for (const running of [false, true]) {
  test(`abort with a settle already queued delivers it and no aborted one (turn running: ${running})`, (t) => {
    const { queues, clock, logger } = make(t);
    let ended = 0;
    const session = new ClaudeChildSession({
      sessionId: "sid",
      queues,
      clock,
      logger,
      turnRunning: () => running,
      endTurn: () => ended++,
    });
    const seen: SettledInfo[] = [];
    session.onSettled((info) => seen.push(info));
    session.sendUserMessage("do it", "prompt");
    queues.settled.append({ sessionId: "sid", stopHookActive: false, at: 900, finalText: "done" });
    session.abort();
    assert.deepEqual(seen, [{ aborted: false, finalText: "done" }]);
    assert.equal(session.settledAt(), 900);
    assert.equal(ended, running ? 1 : 0);
  });
}
