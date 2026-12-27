// Delegated Claude child: the owner's interrupt, landed or not, with texts queued or printed.
// The model, the harness and the two switches that must make these fail: support/claude-child-delegation.ts.

import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { type OpenChildWake } from "../src/adapters/claude-owner-notifier.ts";
import { scenarioWake, harness, cannotQueue, heldBy } from "./support/claude-child-delegation.ts";

function scenarios(wake: OpenChildWake): void {
  const held = heldBy(wake);

  /** The owner's interrupt_agent as the child sees it: hc's Esc (unless it missed), then the record. */
  async function interrupt(h: Awaited<ReturnType<typeof harness>>, landed = true) {
    if (landed) h.esc();
    await h.pass(100); // the continuation turn starts after the interrupted one was recorded as ended
    await h.store.append(h.mailbox, "interrupt", {
      ...h.envelope(),
      kind: "interrupt",
      requestId: h.requestId,
      text: "do this instead",
    });
    await h.server().child.runtime.poll();
    await h.server().child.runtime.whenIdle();
  }

  test("F6 an interrupt during a turn: the continuation reaches the child and one result answers it", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await interrupt(h);
    const woken = await h.rewake();
    assert.equal(woken.code, 2);
    assert.match(woken.text, /do this instead/);
    h.notYet();
    assert.notEqual(h.store.readState(a.mailbox)!.activeRequestId, undefined, "kid-a is kept");
    await h.stop("changed course");
    h.notYet();
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
    assert.equal(h.results()[0]!.outcome, "completed");
  });

  test("F6c an interrupt with no hook waiting: the owner is told, and a typed prompt delivers it", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    h.killWatch();
    // The end of the interrupted turn is recorded at the interrupt, not learnt from hc.
    t.mock.method(h.w.hc, "get", () => Promise.reject(new Error("hc is away")));
    await interrupt(h);
    await h.pass(h.w.settings.health.blockedAttentionMs);
    await h.until(() => h.messages().length > 0, "the owner is told");
    assert.match(h.messages()[0]!.text, /message\(s\) it has not read/);
    assert.equal(h.results().length, 0, "the request stays open");
    h.prompt("go on");
    assert.match((await h.rewake()).text, /do this instead/);
    await h.stop("final");
    h.verdict("final");
  });

  test("F6d an interrupt during a turn that a report started", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake();
    await interrupt(h);
    assert.match((await h.rewake()).text, /do this instead/);
    h.notYet();
    await h.stop("final");
    h.verdict("final");
  });

  test("F6e an interrupt that did not land: the turn takes the text in and ends normally", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await interrupt(h, false);
    assert.match((await h.rewake()).text, /do this instead/);
    await h.stop("final");
    h.verdict("final");
  });

  test("F6f an interrupt that did not land, as the turn ends: the stop is blocked with the text", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await interrupt(h, false);
    assert.match(h.hookStop("old answer") ?? "", /do this instead/);
    await h.settle();
    h.notYet();
    await h.stop("final", true);
    h.verdict("final");
  });

  test("F6g a continuation that cannot be queued ends as interrupted and names the agents still working", async (t) => {
    cannotQueue(t, "do this instead");
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await interrupt(h);
    await h.until(() => h.results().length > 0, "the interrupted result");
    const result = h.results()[0]!;
    assert.equal(result.outcome, "interrupted");
    assert.deepEqual(result.runningAgents, ["kid-a"]);
    assert.equal(result.runningTasks, undefined, "they are agents, not background tasks");
    assert.equal(h.store.readState(a.mailbox)!.activeRequestId !== undefined, true);
    const listed = await h.w.hc.list({ labels: { "pelegate.label": "kid-a" } });
    assert.equal(listed.terminals.length, 1, "the child of this child is still live");
  });

  test("F6b an interrupt while the result is held continues the child", async (t) => {
    const { h, a } = await held(t);
    await h.store.append(h.mailbox, "interrupt", {
      ...h.envelope(),
      kind: "interrupt",
      requestId: h.requestId,
      text: "DO-INSTEAD",
    });
    await h.server().child.runtime.poll();
    const read = await h.rewake();
    assert.match(read.text, /DO-INSTEAD/);
    await h.stop("changed course");
    h.notYet();
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
  });

  /** A turn that a steer is about to keep going: its Stop block holds the text. */
  async function blockedOnSteer(t: TestContext) {
    const h = await harness(t, wake);
    await h.begin();
    await h.pass(1000);
    await h.steer("STEER-S");
    assert.match(h.hookStop("first answer") ?? "", /STEER-S/);
    return h;
  }

  /** The same with a child's report in the block. */
  async function blockedOnReport(t: TestContext) {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    h.killWatch(); // or the waiting watch may take the report before the stop does
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.match(h.hookStop("first answer") ?? "", /REPORT-A/);
    return h;
  }

  for (const [queue, blocked, text] of [
    ["a steer", blockedOnSteer, "STEER-S"],
    ["a report", blockedOnReport, "REPORT-A"],
  ] as const) {
    test(`F6e ${queue} printed by a Stop block is not delivered again after an interrupt`, async (t) => {
      const h = await blocked(t);
      await interrupt(h);
      const woken = await h.rewake();
      assert.match(woken.text, /do this instead/);
      h.notYet();
      await h.stop("final");
      h.verdict("final");
      await h.pass(60_000);
      await h.rewake();
      assert.equal(h.count(text), 1);
    });

    test(`F6f ${queue} in a block not recorded as printed is delivered again after an interrupt`, async (t) => {
      const h = await blocked(t);
      // A hook killed before its print returned leaves no printed mark.
      rmSync(join(h.mailbox, "claude-stop-printed"));
      await interrupt(h);
      const woken = await h.rewake();
      assert.match(woken.text, /do this instead/);
      assert.match(woken.text, new RegExp(text));
    });
  }

  test("F6g an interrupt that did not land, before the block: the block's text is confirmed once", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await interrupt(h, false);
    assert.match(h.hookStop("old answer") ?? "", /do this instead/);
    await h.stop("final");
    h.verdict("final");
    await h.pass(60_000);
    await h.rewake();
    assert.equal(h.count("do this instead"), 1);
  });

  test("F6h the end of an interrupted turn cannot be written and hc is away: the owner is still told", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    h.killWatch();
    t.mock.method(h.w.hc, "get", () => Promise.reject(new Error("hc is away")));
    const end = join(h.mailbox, "claude-turn-ended");
    rmSync(end, { force: true });
    mkdirSync(end);
    await interrupt(h);
    rmSync(end, { recursive: true });
    await h.pass(h.w.settings.health.blockedAttentionMs * 2);
    assert.match(h.messages().at(-1)?.text ?? "", /not read/);
  });

  test("R2 an interrupt during a report-woken turn, answered once, leaves nothing waiting", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2); // the report's turn runs
    await h.store.append(h.mailbox, "interrupt", {
      ...h.envelope(),
      kind: "interrupt",
      requestId: h.requestId,
      text: "DO-INSTEAD",
    });
    await h.server().child.runtime.poll();
    assert.match((await h.rewake()).text, /DO-INSTEAD/);
    await h.stop("final");
    h.verdict("final");
    assert.equal((await h.rewake()).code, 0, "a finished request leaves no waiting mark");
  });
}

scenarios(scenarioWake);
