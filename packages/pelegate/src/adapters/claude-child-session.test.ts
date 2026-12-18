import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { CapturingLogger } from "../../test/support/service-harness.ts";
import type { SettledInfo } from "../ports/runtime.ts";
import { ClaudeChildSession } from "./claude-child-session.ts";
import { FileQueue, openClaudeQueues, parseSettled } from "./claude-queue.ts";

function make(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pelegate-session-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mailboxRoot = join(root, "mailboxes");
  const mailbox = join(mailboxRoot, "a".repeat(32));
  mkdirSync(mailbox, { recursive: true });
  const queues = openClaudeQueues(mailboxRoot, mailbox);
  const clock = new FakeClock(1000);
  const logger = new CapturingLogger();
  const session = new ClaudeChildSession({
    sessionId: "sid",
    queues,
    clock,
    logger,
  });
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
  queues.settled.append({
    sessionId: "sid",
    stopHookActive: false,
    at: 1,
    finalText: "result",
  });
  clock.advance(250);
  assert.deepEqual(seen, [{ info: { aborted: false, finalText: "result" }, idle: true }]);
  assert.equal(queues.settled.list().length, 0);
  clock.advance(1000);
  assert.equal(seen.length, 1, "a consumed event is not replayed");
});

test("events arriving before a listener subscribes are kept for it", (t) => {
  const { session, queues, clock } = make(t);
  session.open();
  queues.settled.append({
    sessionId: "sid",
    stopHookActive: false,
    at: 1,
    finalText: "early",
  });
  clock.advance(500);
  assert.equal(queues.settled.list().length, 1);
  const texts: (string | undefined)[] = [];
  session.onSettled((info) => texts.push(info.finalText));
  clock.advance(250);
  assert.deepEqual(texts, ["early"]);
});

test("open() empties stale injections but keeps settles for delivery", (t) => {
  const { session, queues, clock } = make(t);
  queues.injections.append({ text: "stale", mode: "prompt", at: 1 });
  queues.settled.append({
    sessionId: "old",
    stopHookActive: false,
    at: 1,
    finalText: "gap",
  });
  session.open();
  assert.equal(queues.injections.list().length, 0);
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
  queues.settled.append({
    sessionId: "sid",
    stopHookActive: false,
    at: 1,
    finalText: "r",
  });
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
  queues.settled.append({
    sessionId: "sid",
    stopHookActive: false,
    at: 1,
    finalText: "r",
  });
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

test("after abort a prompt cannot be delivered, with cause and action; a steer still queues", (t) => {
  const { session, queues } = make(t);
  session.sendUserMessage("work", "prompt");
  session.abort();
  assert.throws(
    () => session.sendUserMessage("continue", "prompt"),
    /nothing can wake it.*Action:/,
  );
  assert.equal(queues.injections.list().length, 1);
  session.sendUserMessage("steer", "steer");
  assert.equal(queues.injections.list().length, 2);
});

test("a real settle after abort lets prompts queue again", (t) => {
  const { session, queues, clock } = make(t);
  session.open();
  session.onSettled(() => {});
  session.abort();
  queues.settled.append({
    sessionId: "sid",
    stopHookActive: false,
    at: 1,
    finalText: "r",
  });
  clock.advance(250);
  session.sendUserMessage("again", "prompt");
  assert.equal(queues.injections.list().length, 1);
});

test("a later turn's settle, written by a fresh Stop hook process, is delivered too", (t) => {
  const { session, queues, clock } = make(t);
  session.open();
  const texts: (string | undefined)[] = [];
  session.onSettled((info) => texts.push(info.finalText));
  // Each `hook stop` is its own process, so each turn writes through a fresh queue.
  const fresh = () =>
    new FileQueue({
      directory: queues.settled.directory,
      anchor: join(queues.settled.directory, ".."),
      parse: parseSettled,
    });
  fresh().append({
    sessionId: "sid",
    stopHookActive: false,
    at: 1,
    finalText: "turn 1",
  });
  clock.advance(250);
  fresh().append({
    sessionId: "sid",
    stopHookActive: false,
    at: 2,
    finalText: "turn 2",
  });
  clock.advance(250);
  assert.deepEqual(texts, ["turn 1", "turn 2"]);
});
