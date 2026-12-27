// Delegated Claude child: what hc says about the terminal, and when a turn counts as over.
// The model, the harness and the two switches that must make these fail: support/claude-child-delegation.ts.

import assert from "node:assert/strict";
import test from "node:test";
import { type OpenChildWake } from "../src/adapters/claude-owner-notifier.ts";
import { scenarioWake, heldBy, stuck, printedThenLost } from "./support/claude-child-delegation.ts";

function scenarios(wake: OpenChildWake): void {
  const held = heldBy(wake);

  test("E5 while hc cannot be asked, a running turn is left as it is", async (t) => {
    const { h, a } = await held(t);
    await printedThenLost(h, a);
    h.esc();
    t.mock.method(h.w.hc, "get", async () => {
      throw new Error("hc is unreachable");
    });
    await h.pass(600_000);
    assert.equal(stuck(h).length, 0, "nothing is concluded from no answer");
    assert.equal(h.results().length, 0);
  });

  test("E6 one idle reading during a long turn does not end it", async (t) => {
    const { h, a } = await held(t);
    await printedThenLost(h, a);
    h.status("idle");
    await h.pass(30_000); // health.staleScanMs: exactly one scan
    h.status("working");
    await h.pass(600_000);
    assert.equal(stuck(h).length, 0);
  });

  test("E7 a turn that starts after the first idle reading is not ended by the second", async (t) => {
    const { h, a } = await held(t);
    await printedThenLost(h, a);
    h.status("idle");
    await h.pass(30_000);
    h.prompt("the next turn");
    h.status("idle"); // hc has not yet heard of it
    await h.pass(30_000);
    h.status("working");
    await h.pass(600_000);
    assert.equal(stuck(h).length, 0);
  });
}

scenarios(scenarioWake);
