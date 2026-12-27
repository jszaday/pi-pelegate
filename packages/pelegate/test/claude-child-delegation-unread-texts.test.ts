// Delegated Claude child: texts that no watch or hook gets into the conversation.
// The model, the harness and the two switches that must make these fail: support/claude-child-delegation.ts.

import assert from "node:assert/strict";
import test from "node:test";
import { type OpenChildWake } from "../src/adapters/claude-owner-notifier.ts";
import { scenarioWake, harness, heldBy, stuck } from "./support/claude-child-delegation.ts";

function scenarios(wake: OpenChildWake): void {
  const held = heldBy(wake);

  test("B2 a text no watch is left to deliver is reported to the owner once, and still arrives", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake({ enter: false }); // the idle child's watch dies with the text in flight
    await h.pass(100_000);
    assert.equal(stuck(h).length, 0, "not before health.blockedAttentionMs");
    await h.pass(200_000);
    assert.equal(stuck(h).length, 1, "told once");
    assert.match(stuck(h)[0]!.text, /1 message\(s\).*typing any prompt in its terminal/s);
    assert.equal(h.results().length, 0, "still held");
    h.prompt("a person looks in"); // arms a watch again
    await h.stop("noted");
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
    assert.equal(stuck(h).length, 1);
  });

  test("B4 the newest watch is killed with nothing queued, then a report arrives: the owner is told once", async (t) => {
    const { h, a } = await held(t);
    h.killWatch();
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.pass(300_000);
    assert.equal(
      h.count("REPORT-A") + stuck(h).length,
      1,
      "it reaches the child, or the owner hears",
    );
    assert.equal(h.results().length, 0, "still held");
  });

  test("B2b a text queued behind a long turn is reported only once no turn runs", async (t) => {
    const { h, a } = await held(t);
    h.prompt("a long task");
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake({ enter: false });
    await h.pass(300_000);
    assert.equal(stuck(h).length, 0, "not while the turn runs");
    await h.stop("done with the long task");
    h.killWatch();
    await h.pass(300_000);
    assert.equal(stuck(h).length, 1);
  });

  test("E8 a stop hook killed after it blocked: the text it held still arrives", async (t) => {
    const h = await harness(t, wake, { watchMs: 600_000 });
    await h.begin();
    const a = await h.delegate("kid-a");
    h.killWatch(); // only the stop hook finds the report
    await h.taken(a, await h.report(a, "REPORT-A"));
    h.killedStop("waiting on kid-a");
    assert.equal(h.count("REPORT-A"), 0, "Claude Code never had the reason");
    assert.equal((await h.rewake()).code, 2); // the watch of the same Stop event
    assert.equal(h.count("REPORT-A"), 1);
    await h.stop("final");
    h.verdict("final");
  });
}

scenarios(scenarioWake);
