// Delegated Claude child: reports and steers reach it, and only the turn that has them answers.
// The model, the harness and the two switches that must make these fail: support/claude-child-delegation.ts.

import assert from "node:assert/strict";
import test from "node:test";
import { type OpenChildWake } from "../src/adapters/claude-owner-notifier.ts";
import { serviceWorld } from "./support/service-harness.ts";
import { scenarioWake, harness, heldBy } from "./support/claude-child-delegation.ts";

function serviceMaxDepth(): number {
  const limit = serviceWorld();
  limit.cleanup();
  return limit.settings.delegation.maxAgentDepth;
}

/** STOP_BLOCK_LIMIT of cli/child-hook.ts: consecutive stop blocks the hook issues. */
const STOP_BLOCK_LIMIT = 7;

function scenarios(wake: OpenChildWake): void {
  const held = heldBy(wake);

  test("F1 a report while the child is idle wakes it, and only that turn answers", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2);
    h.notYet();
    await h.stop("final");
    h.verdict("final");
  });

  test("F2 a report read while the final message is written is acted on before the child answers", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.taken(a, await h.report(a, "REPORT-A"));
    const read = await h.rewake({ enter: false });
    await h.stop("written without the report");
    h.notYet();
    await h.enter(read.text); // it starts a later turn
    await h.stop("final");
    h.verdict("final");
  });

  test("F2b an owner steer during a turn is delivered at once, and the turn answers", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.steer("STEER-NOW");
    assert.equal((await h.rewake()).code, 2);
    assert.equal(h.count("STEER-NOW"), 1);
    await h.stop("steered, waiting on kid-a");
    h.notYet();
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
  });

  test("F3a a report queued with no watch left waiting blocks the stop", async (t) => {
    const h = await harness(t, wake, { watchMs: 3000 });
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.pass(5000); // the watch armed during the turn has timed out
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.ok(await h.stop("old"), "blocked");
    h.notYet();
    await h.stop("final", true);
    h.verdict("final");
  });

  test("F3b a report between the recorded stop and the runtime's poll holds the result", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    h.server().paused = true;
    assert.equal(h.hookStop("old"), undefined);
    await h.taken(a, await h.report(a, "REPORT-A"));
    const early = await h.rewake({ enter: false }); // the Stop's watch takes it before the poll
    h.server().paused = false;
    await h.settle();
    h.notYet();
    await h.enter(early.text);
    await h.stop("final");
    h.verdict("final");
  });

  test("F3d a report after the runtime polled the stop", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2);
    h.notYet();
    await h.stop("final");
    h.verdict("final");
  });

  test("F7 children that finish after the turn ended yield one result, from the last turn", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    const b = await h.delegate("kid-b");
    await h.stop("dispatched");
    h.notYet();
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2);
    await h.stop("got A");
    h.notYet();
    await h.taken(b, await h.report(b, "REPORT-B"));
    assert.equal((await h.rewake()).code, 2);
    await h.stop("got both");
    h.verdict("got both");
  });

  test("F8 more stop blocks than Claude Code allows, a report at each: nothing lost", async (t) => {
    const h = await harness(t, wake, { watchMs: 3000 });
    await h.begin();
    const kids = [];
    for (let i = 0; i <= STOP_BLOCK_LIMIT; i++) kids.push(await h.delegate(`kid-${i}`));
    for (const [i, kid] of kids.entries()) {
      await h.pass(5000); // no watch is left, so the stop itself has to find the report
      await h.taken(kid, await h.report(kid, `REPORT-${i}-END`));
      await h.stop(`turn ${i}`, i > 0);
      h.notYet();
    }
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
  });

  test("F9 a message from a child after this child's result was sent", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
    const late = {
      ...h.kidEnvelope(a),
      kind: "ownerMessage" as const,
      piSessionId: h.store.readState(a.mailbox)!.piSessionId,
      text: "LATE-WORD",
    };
    await h.store.append(a.mailbox, "ownerMessage", late);
    await h.taken(a, late.id);
    assert.equal((await h.rewake()).code, 2);
    assert.equal(h.count("LATE-WORD"), 1);
    await h.stop("about the late word");
    assert.equal(h.results().length, 1, "no second result");
    assert.ok(
      h.messages().some((m) => m.text.includes("about the late word")),
      "the owner gets the late turn as a message",
    );
  });

  test("F13 a non-waking notice alone does not wake, block or hold; a waking one carries it", async (t) => {
    const { h, a } = await held(t);
    // No record kind sent by a child is non-waking, so the notice is given to the wake's notifier.
    h.server().notifier!.deliver({ kind: "attention", wake: false, content: "QUIET-NOTE" });
    const quiet = await h.rewake(); // the watch times out
    assert.doesNotMatch(quiet.text, /QUIET-NOTE/);
    assert.equal(h.hookStop("still waiting"), undefined, "does not block a stop");
    await h.settle();
    await h.taken(a, await h.report(a, "REPORT-A"));
    const loud = await h.rewake();
    assert.match(loud.text, /QUIET-NOTE/);
    await h.stop("final");
    h.verdict("final");
  });

  test("F13 a non-waking notice does not hold a result", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    h.server().notifier!.deliver({ kind: "attention", wake: false, content: "QUIET-NOTE" });
    await h.stop("final");
    assert.deepEqual(
      h.results().map((r) => r.text),
      ["final"],
    );
  });

  test("F15 a watch that times out while children run still leaves the child wakeable", async (t) => {
    const { h, a } = await held(t);
    const timedOut = await h.rewake();
    assert.equal(timedOut.code, 2, "woken for a turn whose stop arms the next watch");
    assert.match(timedOut.text, /still outstanding/);
    await h.stop("still waiting");
    h.notYet();
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
  });

  test("F15 with no children the watch times out silently", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await h.stop("final");
    assert.deepEqual(await h.rewake(), { code: 0, text: "" });
  });

  test("R1 a steer read just before the stop, then a report: no result before both are answered", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.steer("STEER");
    const read = await h.rewake({ enter: false }); // read while the final message is written
    await h.stop("written before the steer");
    h.notYet();
    await h.enter(read.text); // the steer's turn
    await h.taken(a, await h.report(a, "REPORT-A"));
    const report = await h.rewake({ enter: false });
    await h.stop("answer to the steer only");
    h.notYet();
    await h.enter(report.text);
    await h.stop("final");
    h.verdict("final");
  });

  test("R5 a person's prompt while children work", async (t) => {
    const { h, a } = await held(t);
    h.prompt("how is it going?");
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2); // at a tool boundary of the person's turn
    await h.stop("final");
    h.verdict("final");
  });

  for (const [who, options] of [
    ["with an owner side", {}],
    ["without one", { depth: serviceMaxDepth() }],
  ] as const) {
    test(`B1 an owner steer queued after stop listed the queue holds the result, ${who}`, async (t) => {
      const h = await harness(t, wake, options);
      await h.begin();
      h.server().paused = true;
      assert.equal(h.hookStop("old"), undefined);
      await h.steer("LATE-STEER");
      h.server().paused = false;
      await h.settle();
      h.notYet();
      assert.equal((await h.rewake()).code, 2);
      await h.stop("final");
      h.verdict("final");
    });
  }

  test("B3 a watch that times out between the stop and the poll still leaves the child wakeable", async (t) => {
    const h = await harness(t, wake, { watchMs: 3000 });
    await h.begin();
    const a = await h.delegate("kid-a");
    h.server().paused = true;
    assert.equal(h.hookStop("waiting"), undefined);
    const timedOut = await h.rewake(); // the Stop's watch, before the server has read the settle
    assert.equal(timedOut.code, 2, "woken between the stop and the poll");
    h.server().paused = false;
    await h.settle();
    h.notYet();
    await h.stop("still waiting");
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
  });
}

scenarios(scenarioWake);
