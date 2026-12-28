// Delegated Claude child: server restarts and deaths, and hooks that die, lose and repeat nothing.
// The model, the harness and the two switches that must make these fail: support/claude-child-delegation.ts.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { type OpenChildWake } from "../src/adapters/claude-owner-notifier.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { scenarioWake, harness, cannotQueue, heldBy } from "./support/claude-child-delegation.ts";

function scenarios(wake: OpenChildWake): void {
  const held = heldBy(wake);

  test("R11 a server that dies with an interrupt's text unsent, while a later turn runs: the owner hears", async (t) => {
    cannotQueue(t, "do this instead");
    const h = await harness(t, wake);
    await h.begin();
    h.esc();
    await h.pass(100);
    await h.store.append(h.mailbox, "interrupt", {
      ...h.envelope(),
      kind: "interrupt",
      requestId: h.requestId,
      text: "do this instead",
    });
    await h.server().child.runtime.poll();
    await h.server().child.runtime.whenIdle();
    const dying = h.server();
    dying.dead = true;
    await dying.child.close();
    h.prompt("go on");
    await h.start();
    await h.pass(2000);
    h.notYet();
    assert.equal(h.store.readState(h.mailbox)!.activeRequestId, h.requestId, "still open");
    const notices = h.messages().map((m) => m.text);
    assert.equal(notices.length, 1);
    // This child is a Claude Code one, which resume_agent refuses.
    assert.match(
      notices[0]!,
      /restarted.*delivered.*interrupt_agent.*delegate_agent for a Claude Code/s,
    );
    await h.stop("final");
    h.verdict("final");
  });

  test("F4 a server restart before the report is queued", async (t) => {
    const { h, a } = await held(t);
    await h.server().child.close();
    const id = await h.report(a, "REPORT-A"); // no server: only the record in the mailbox
    await h.start();
    await h.taken(a, id);
    h.notYet();
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
  });

  test("F5 a server restart with the report queued and unread", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.server().child.close();
    await h.start();
    await h.settle();
    h.notYet();
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
  });

  test("F5b the hook reads the report while no server runs, then a server starts", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.server().child.close();
    assert.equal((await h.rewake()).code, 2);
    await h.start();
    await h.settle();
    h.notYet();
    await h.stop("final");
    h.verdict("final");
  });

  test("F5c a restart with an owner steer queued as well as the report", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.steer("STEER-KEPT");
    await h.server().child.close();
    await h.start();
    await h.pass(2000);
    await h.rewake();
    await h.stop("final");
    t.diagnostic(`steer printed ${h.count("STEER-KEPT")} time(s)`);
    assert.equal(h.count("STEER-KEPT"), 1, "the steer is delivered once");
    h.verdict("final");
  });

  test("F10 a graceful exit while children run sends no result and leaves them running", async (t) => {
    const { h, a } = await held(t);
    await h.server().child.close();
    h.notYet();
    assert.ok(h.store.readState(a.mailbox)!.activeRequestId, "the child's request is still open");
    await h.start();
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
  });

  // Simulated kill: close() releases the claim as the dead-holder takeover would, while every notice
  // and marker write of the dead server is dropped. Not covered: a write cut half way, the stale-lock
  // takeover itself and a real signal.
  test("F10 an abrupt death loses nothing that was still unflushed", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    const b = await h.delegate("kid-b");
    await h.stop("waiting");
    const dying = h.server();
    dying.dead = true;
    const idA = await h.report(a, "REPORT-A");
    await h.pass(2000);
    assert.equal(h.store.isProcessed(a.mailbox, "owner", idA), false, "not taken by the dead one");
    await dying.child.close();
    h.notYet();
    await h.start();
    await h.taken(a, idA);
    await h.rewake();
    await h.stop("got A");
    h.notYet();
    await h.taken(b, await h.report(b, "REPORT-B"));
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
  });

  test("R4 the rewake hook dies after printing, before the text is seen", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake({ enter: false }); // nobody ever sees this text
    await h.stop("written without the report");
    h.notYet();
    // That Stop armed the next watch, which queues the unseen text again.
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
  });

  test("R6 an unreadable bootstrap at a restart with reports queued", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.server().child.close();
    writeFileSync(join(h.mailbox, "bootstrap.json"), "{");
    await h.start();
    assert.equal((await h.server().child.started)?.status, "failed");
    assert.equal(h.tool("delegate_agent"), undefined);
    assert.equal((await h.rewake()).code, 2);
    assert.equal(h.count("REPORT-A"), 1, "the queued report still arrives");
    assert.equal(h.results().length, 0);
  });

  test("R9 a settle recorded while no server ran is resolved at the start, and nothing wakes after it", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await h.server().child.close();
    assert.equal(h.hookStop("final"), undefined);
    await h.start();
    await h.settle();
    h.verdict("final");
    assert.deepEqual(await h.rewake(), { code: 0, text: "" });
  });

  test("R10 a turn after the result was sent leaves no waiting mark", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await h.stop("final");
    h.prompt("one more thing");
    await h.stop("about that");
    assert.deepEqual(await h.rewake(), { code: 0, text: "" });
  });

  test("R7 a server death between queueing a report and its processed mark loses nothing", async (t) => {
    const { h, a } = await held(t);
    const dying = h.server();
    dying.noReceipt = true;
    const id = await h.report(a, "REPORT-A");
    await h.taken(a, id);
    assert.equal(h.store.isProcessed(a.mailbox, "owner", id), false);
    dying.dead = true;
    await dying.child.close();
    await h.start();
    await h.until(() => h.store.isProcessed(a.mailbox, "owner", id), "redelivered");
    await h.rewake();
    await h.stop("final");
    const { lost, repeated, early } = h.metrics();
    assert.deepEqual({ lost, early }, { lost: 0, early: 0 });
    assert.ok(repeated <= 1, "a repeat is allowed");
    assert.deepEqual(
      h.results().map((r) => r.text),
      ["final"],
    );
  });

  test("R8 an owner text injected again after a server death is queued once", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await h.delegate("kid-a");
    const marks = t.mock.method(FileMailboxStore.prototype, "markProcessed", async () => {
      throw new Error("the server dies before it saves the mark");
    });
    await h.steer("STEER-ONCE");
    await h.server().child.close();
    marks.mock.restore();
    await h.start();
    await h.pass(2000);
    await h.rewake();
    assert.equal(h.count("STEER-ONCE"), 1);
  });

  test("R11 a server death before the waiting mark is cleared: the next server clears it", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    h.server().noClear = true;
    await h.stop("final");
    await h.server().child.close();
    writeFileSync(join(h.mailbox, "bootstrap.json"), "{"); // a refused start writes no state
    await h.start();
    assert.deepEqual(await h.rewake(), { code: 0, text: "" });
    h.verdict("final");
  });
}

scenarios(scenarioWake);
