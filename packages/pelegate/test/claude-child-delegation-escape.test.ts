// Delegated Claude child: Esc or an error ends a turn with no Stop hook.
// The model, the harness and the two switches that must make these fail: support/claude-child-delegation.ts.

import assert from "node:assert/strict";
import test from "node:test";
import { type OpenChildWake } from "../src/adapters/claude-owner-notifier.ts";
import {
  scenarioWake,
  harness,
  cannotQueue,
  heldBy,
  stuck,
  printedThenLost,
} from "./support/claude-child-delegation.ts";

function scenarios(wake: OpenChildWake): void {
  const held = heldBy(wake);

  test("E1 Esc after a text was printed and not taken in: the owner is told once, and it still arrives", async (t) => {
    const { h, a } = await held(t);
    await printedThenLost(h, a);
    h.esc();
    await h.pass(600_000);
    assert.equal(stuck(h).length, 1);
    assert.equal(h.results().length, 0, "Esc sends no result: the request stays open");
    h.prompt("a person looks in");
    await h.stop("noted");
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
    assert.equal(stuck(h).length, 1);
  });

  test("E2 Esc with a watch still waiting: it delivers the unseen text by itself", async (t) => {
    const h = await harness(t, wake, { watchMs: 600_000 });
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.stop("waiting on kid-a");
    await printedThenLost(h, a);
    h.prompt("never mind"); // this turn's watch is waiting when Esc is pressed
    h.esc();
    assert.equal((await h.rewake()).code, 2);
    assert.equal(h.count("REPORT-A"), 1);
    await h.stop("final");
    h.verdict("final");
  });

  test("E3 Esc in a turn a report woke: a later report the turn never took in is reported", async (t) => {
    const { h, a } = await held(t);
    const b = await h.delegate("kid-b");
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2); // the report's turn runs
    await h.taken(b, await h.report(b, "REPORT-B"));
    await h.rewake({ enter: false });
    h.esc();
    await h.pass(600_000);
    assert.equal(stuck(h).length, 1);
    assert.equal(h.results().length, 0);
  });

  test("E4 after an interrupt closed the request, a report no hook is left to deliver is reported once", async (t) => {
    cannotQueue(t, "DO-INSTEAD"); // the only way an interrupt now closes the request
    const { h, a } = await held(t);
    h.prompt("a long task");
    await h.store.append(h.mailbox, "interrupt", {
      ...h.envelope(),
      kind: "interrupt",
      requestId: h.requestId,
      text: "DO-INSTEAD",
    });
    await h.server().child.runtime.poll();
    await h.until(() => h.results().length > 0, "the interrupted result");
    h.esc(); // hc sent the terminal its interrupt
    h.killWatch();
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.pass(600_000);
    assert.equal(stuck(h).length, 1);
    assert.match(stuck(h)[0]!.text, /Check it with inspect_agent/);
    assert.equal(h.results().length, 1, "no second result");
  });
}

scenarios(scenarioWake);
