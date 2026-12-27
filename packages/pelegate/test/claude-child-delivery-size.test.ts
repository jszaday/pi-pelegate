// Delegated Claude child: one delivery stays under the size at which Claude Code shortens a hook's
// text, and what is left over follows. The harness: support/claude-child-delegation.ts.

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { openChildWake } from "../src/adapters/claude-owner-notifier.ts";
import { DELIVERY_MAX_CHARS, STOP_BLOCK_LIMIT } from "../src/cli/child-hook.ts";
import { openClaudeQueues } from "../src/adapters/claude-queue.ts";
import { harness } from "./support/claude-child-delegation.ts";

/** Claude Code's bound, which the constant must stay under. */
const CLAUDE_CODE_CHARS = 50_000;

const text = (token: string, chars = 30_000) => `${token}:${"x".repeat(chars)}:end-${token}`;

async function child(t: Parameters<typeof harness>[0]) {
  const h = await harness(t, openChildWake, { watchMs: 600_000 });
  await h.begin();
  await h.stop("ready");
  const queues = openClaudeQueues(join(h.ctx.dataRoot, "mailboxes"), h.mailbox);
  let n = 0;
  return {
    h,
    queues,
    steer: (value: string) =>
      queues.injections.append({ text: value, mode: "steer", at: h.w.clock.now() + n++ }),
    report: (value: string, wake = true) =>
      queues.reports.append({ text: value, wake, kind: "result", at: h.w.clock.now() + n++ }),
    queued: () => queues.injections.list().length + queues.reports.list().length,
  };
}

/** Each token whole, once, in this order, over deliveries of at most the bound. */
function assertArrived(deliveries: string[], tokens: string[]) {
  const all = deliveries.join("\n");
  const found = [...all.matchAll(/(\w+):x+:end-\1/g)].map((m) => m[1]);
  assert.deepEqual(found, tokens);
  for (const delivery of deliveries) assert.ok(delivery.length < CLAUDE_CODE_CHARS);
}

test("the delivery bound leaves room under Claude Code's", () => {
  assert.ok(DELIVERY_MAX_CHARS < CLAUDE_CODE_CHARS);
});

test("texts over the bound together arrive whole over several hook rewake deliveries", async (t) => {
  const f = await child(t);
  const tokens = ["A", "B", "C"];
  for (const token of tokens) f.steer(text(token));
  const deliveries: string[] = [];
  for (const left of [2, 1, 0]) {
    const { code, text: out } = await f.h.rewake({ enter: false });
    assert.equal(code, 2);
    assert.equal(f.queued(), left, "what is not printed stays queued");
    deliveries.push(out);
    await f.h.enter(out); // UserPromptSubmit arms the watch that takes the next one
  }
  assertArrived(deliveries, tokens);
});

test("texts over the bound arrive through hook stop, past the limit of blocks in a row", async (t) => {
  const f = await child(t);
  f.h.killWatch();
  f.h.prompt("work");
  f.h.killWatch(); // only the stop hook finds the texts
  const tokens = Array.from({ length: STOP_BLOCK_LIMIT + 2 }, (_, i) => `T${i}`);
  for (const token of tokens) f.steer(text(token));
  const deliveries: string[] = [];
  for (;;) {
    const reason = f.h.hookStop("more");
    if (reason === undefined) break;
    f.h.killWatch();
    deliveries.push(reason);
  }
  assert.equal(deliveries.length, STOP_BLOCK_LIMIT);
  assert.equal(f.queued(), 2, "the rest is left for the next wake");
  f.h.prompt("a person looks in");
  for (let i = 0; i < 2; i++) deliveries.push((await f.h.rewake()).text);
  assertArrived(deliveries, tokens);
});

test("one text over the bound alone is still delivered", async (t) => {
  const f = await child(t);
  f.steer(text("BIG", CLAUDE_CODE_CHARS));
  f.steer(text("NEXT", 10));
  const first = await f.h.rewake();
  assert.match(first.text, /end-BIG/);
  assert.doesNotMatch(first.text, /NEXT/);
  assert.match((await f.h.rewake()).text, /NEXT:x+:end-NEXT/);
});

test("reports that do not wake cannot keep a waking one out, nor be left behind by one", async (t) => {
  const f = await child(t);
  f.report(text("QUIET1"), false);
  f.report(text("QUIET2"), false);
  f.report(text("LOUD"));
  f.report(text("LATER"), false);
  const deliveries: string[] = [];
  for (let i = 0; i < 4; i++) deliveries.push((await f.h.rewake()).text);
  assertArrived(deliveries, ["QUIET1", "QUIET2", "LOUD", "LATER"]);
  assert.equal(f.queued(), 0);
});

test("a result is held while a report that does not wake waits for the next delivery", async (t) => {
  const f = await child(t);
  const wake = openChildWake({
    queues: f.queues,
    dataRoot: "",
    mailbox: f.h.mailbox,
    clock: f.h.w.clock,
    logger: f.h.w.logger,
    alert: () => {},
  });
  f.report(text("LOUD"));
  f.report(text("QUIET"), false);
  const first = await f.h.rewake({ enter: false });
  f.queues.reports.acknowledge(() => true); // taken in; the rest is still queued
  assert.equal(wake.mustHold(undefined), true);
  assert.equal(wake.pendingCount(), 1, "the owner hears of it if no hook takes it");
  await f.h.enter(first.text);
  assert.match((await f.h.rewake()).text, /end-QUIET/);
  assert.equal(wake.mustHold(undefined), false);

  // Negative control: once the queues have emptied, a report that does not wake waits again.
  await f.h.pass(1000);
  f.report("alone", false);
  await f.h.pass(1000);
  assert.equal(f.queued(), 1, "no watch takes it");
});

test("a report sent from the backlog and never taken in is queued again and holds the result", async (t) => {
  const f = await child(t);
  const wake = openChildWake({
    queues: f.queues,
    dataRoot: "",
    mailbox: f.h.mailbox,
    clock: f.h.w.clock,
    logger: f.h.w.logger,
    alert: () => {},
  });
  f.report(text("LOUD"));
  f.report(text("QUIET"), false);
  await f.h.rewake();
  assert.match((await f.h.rewake({ enter: false })).text, /end-QUIET/);
  assert.equal(f.queued(), 0, "only in flight");
  f.h.prompt("a person looks in"); // a watch reads the queues while nothing is queued
  await f.h.pass(1000);
  await f.h.stop("noted");
  assert.equal(wake.mustHold(undefined), true);
  const again = await f.h.rewake({ enter: false }); // with no turn running it is put back
  assert.match(again.text, /end-QUIET/);
  assert.equal(wake.mustHold(undefined), true);
  await f.h.enter(again.text);
  assert.equal(wake.mustHold(undefined), false);
});
