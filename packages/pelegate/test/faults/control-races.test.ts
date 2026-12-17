// Concurrent control operations on one child: steer, interrupt, stop and resume interleaved.
// Sources: design 4.5 and 4.6 (interrupt, stop), FM-17 and FM-20 (stop survivors), R11 (one live
// terminal per session), messaging.ts FM-33 (accepted in every non-terminal state).

import assert from "node:assert/strict";
import test from "node:test";
import { expectFailure, expectOk } from "../support/lifecycle-world.ts";
import { beforeHc, launchedScout, settledScout, type Launched } from "./support/hc-races.ts";

const records = (l: Launched, kind: "steer" | "interrupt") =>
  l.world.w.store.list(l.child.mailbox, [kind]);
const lifecycle = (l: Launched) => l.world.w.store.readState(l.child.mailbox)!.lifecycle;
const injected = (l: Launched, text: string) =>
  l.child.session.injections.filter((i) => i.text.includes(text)).length;
const runs = (l: Launched) => l.world.w.hc.callsTo("terminal.run").length;

test("stop+stop: both succeed, the terminal is removed once, one final state, no error logged", async (t) => {
  const l = await launchedScout(t);
  const [a, b] = await l.world.drive(
    Promise.all([l.world.owner.delegation.stop("scout"), l.world.owner.delegation.stop("scout")]),
  );
  const first = expectOk(a);
  const second = expectOk(b);
  assert.deepEqual([...first.removed, ...second.removed], [l.terminal], "removed exactly once");
  assert.deepEqual(first.stopped, ["scout"]);
  assert.deepEqual(second.stopped, ["scout"]);
  assert.equal(lifecycle(l), "exited");
  assert.deepEqual(l.world.w.logger.at("error"), []);
});

test("stop inside a running stop (second stop starts while the first is killing): both ok, one removal", async (t) => {
  const l = await launchedScout(t);
  let inner: ReturnType<typeof l.world.owner.delegation.stop> | undefined;
  beforeHc(l.world.w.hc, "kill", async () => {
    inner = l.world.owner.delegation.stop("scout");
    await inner;
  });
  const outer = expectOk(await l.world.drive(l.world.owner.delegation.stop("scout")));
  const nested = expectOk(await inner!);
  assert.equal([...outer.removed, ...nested.removed].length, 1, "exactly one removal");
  assert.equal(lifecycle(l), "exited");
  const live = await l.world.liveTerminals();
  assert.deepEqual(live, [], "nothing left running");
  assert.deepEqual(l.world.w.logger.at("error"), []);
});

test("steer+stop in one tick: the steer is written once, never duplicated, and the agent ends exited", async (t) => {
  const l = await launchedScout(t);
  // fastStop removes the grace between interrupt and kill, the window in which a real child's
  // watcher sees the steer. Give the child one backstop poll before the kill, so delivery does not
  // depend on how fast the platform reports the write: inotify answers within the drive's settle,
  // FSEvents on macOS often only after the stop has finished (#239).
  beforeHc(l.world.w.hc, "kill", () => l.world.flush(1));
  const [steer, stop] = await l.world.drive(
    Promise.all([
      l.world.owner.messaging.steer({ agent: "scout", message: "late direction" }),
      l.world.owner.delegation.stop("scout"),
    ]),
  );
  const receipt = expectOk(steer);
  expectOk(stop);
  assert.deepEqual(
    records(l, "steer").map((r) => r.record.id),
    [receipt.recordId],
    "one record, the one the receipt names",
  );
  await l.world.flush(6);
  assert.equal(injected(l, "late direction"), 1, "injected exactly once");
  assert.equal(lifecycle(l), "exited");
});

test("stop+steer in one tick (stop first) behaves the same as steer first", async (t) => {
  const l = await launchedScout(t);
  const [stop, steer] = await l.world.drive(
    Promise.all([
      l.world.owner.delegation.stop("scout"),
      l.world.owner.messaging.steer({ agent: "scout", message: "late direction" }),
    ]),
  );
  expectOk(stop);
  const receipt = expectOk(steer);
  assert.deepEqual(
    records(l, "steer").map((r) => r.record.id),
    [receipt.recordId],
  );
  assert.equal(lifecycle(l), "exited");
});

test("steer in the middle of a stop (between interrupt and kill) is recorded once, never injected twice, and the stop still completes", async (t) => {
  const l = await launchedScout(t);
  let receipt: string | undefined;
  beforeHc(l.world.w.hc, "kill", async () => {
    const out = expectOk(
      await l.world.owner.messaging.steer({ agent: "scout", message: "mid-stop note" }),
    );
    receipt = out.recordId;
  });
  const out = expectOk(await l.world.drive(l.world.owner.delegation.stop("scout")));
  assert.deepEqual(out.stopped, ["scout"]);
  assert.deepEqual(
    records(l, "steer").map((r) => r.record.id),
    [receipt],
  );
  await l.world.flush(6);
  assert.ok(
    injected(l, "mid-stop note") <= 1,
    "never injected twice (the killed child may never see it)",
  );
  assert.equal(lifecycle(l), "exited");
});

test("steer and interrupt after a completed stop fail with not_live and name resume_agent; nothing is written", async (t) => {
  const l = await launchedScout(t);
  expectOk(await l.world.drive(l.world.owner.delegation.stop("scout")));
  const before = JSON.stringify(l.world.w.store.readState(l.child.mailbox));
  const steer = expectFailure(
    await l.world.owner.messaging.steer({ agent: "scout", message: "too late" }),
    "not_live",
  );
  assert.match(steer.message, /exited/);
  assert.match(steer.action, /resume_agent/);
  const interrupt = expectFailure(
    await l.world.owner.messaging.interrupt({ agent: "scout", message: "too late" }),
    "not_live",
  );
  assert.match(interrupt.action, /resume_agent/);
  assert.equal(records(l, "steer").length + records(l, "interrupt").length, 0);
  assert.equal(
    l.world.w.hc.callsTo("terminal.interrupt").length,
    1,
    "only the stop's own interrupt",
  );
  // A third stop is a no-op: same state, no new hc mutation.
  const killsBefore = l.world.w.hc.callsTo("terminal.kill").length;
  expectOk(await l.world.drive(l.world.owner.delegation.stop("scout")));
  assert.equal(
    l.world.w.hc.callsTo("terminal.kill").length,
    killsBefore,
    "idempotent stop kills nothing",
  );
  assert.equal(JSON.stringify(l.world.w.store.readState(l.child.mailbox)), before);
});

type InterruptOutcome = Awaited<ReturnType<Launched["world"]["owner"]["messaging"]["interrupt"]>>;

async function interruptDuringStop(l: Launched, point: "kill" | "rm"): Promise<InterruptOutcome> {
  let outcome: InterruptOutcome | undefined;
  beforeHc(l.world.w.hc, point, async () => {
    // The kill already reported the terminal finished; the tracker's exit settlement (its result
    // append waits on the mailbox lock) is asynchronous, so let it land before the interrupt.
    if (point === "rm") await l.world.flush(3);
    outcome = await l.world.owner.messaging.interrupt({ agent: "scout", message: "redirect" });
  });
  expectOk(await l.world.drive(l.world.owner.delegation.stop("scout")));
  assert.ok(outcome, `the hook before hc ${point} ran`);
  return outcome;
}

test("interrupt landing just before hc kill inside a stop: the agent still counts as live, one record, ok receipt, stop completes", async (t) => {
  const l = await launchedScout(t);
  const seen = await interruptDuringStop(l, "kill");
  const receipt = expectOk(seen);
  assert.deepEqual(
    records(l, "interrupt").map((r) => r.record.id),
    [receipt.recordId],
  );
  assert.equal(lifecycle(l), "exited");
  assert.deepEqual(l.world.w.logger.at("error"), []);
});

test("interrupt landing just before hc rm inside a stop: the stop already marked it exited, so not_live naming resume_agent, nothing written", async (t) => {
  const l = await launchedScout(t);
  const seen = await interruptDuringStop(l, "rm");
  const err = expectFailure(seen, "not_live");
  assert.match(err.action, /resume_agent/);
  assert.equal(records(l, "interrupt").length, 0);
  assert.equal(lifecycle(l), "exited");
  assert.deepEqual(l.world.w.logger.at("error"), []);
});

test("interrupt racing the child's own exit (terminal finished, owner not yet settled): record written, no key sent, ok receipt", async (t) => {
  const l = await launchedScout(t);
  l.world.w.hc.exit(l.terminal, { exit_code: 1 });
  const receipt = expectOk(
    await l.world.owner.messaging.interrupt({ agent: "scout", message: "too late for the key" }),
  );
  assert.equal(receipt.hc, undefined, "nothing to interrupt on a finished terminal");
  assert.equal(l.world.w.hc.callsTo("terminal.interrupt").length, 0);
  assert.deepEqual(
    records(l, "interrupt").map((r) => r.record.id),
    [receipt.recordId],
  );
  await l.world.flush(8);
  assert.equal(l.world.seenOf("result").length, 1, "the exit is still reported once");
});

test("two concurrent steers: two distinct records, each injected exactly once", async (t) => {
  const l = await launchedScout(t);
  const [a, b] = await Promise.all([
    l.world.owner.messaging.steer({ agent: "scout", message: "note alpha" }),
    l.world.owner.messaging.steer({ agent: "scout", message: "note beta" }),
  ]);
  const ids = [expectOk(a).recordId, expectOk(b).recordId];
  assert.equal(new Set(ids).size, 2, "distinct record ids");
  assert.equal(records(l, "steer").length, 2);
  await l.world.flush(6);
  await l.world.flush(6);
  assert.equal(injected(l, "note alpha"), 1);
  assert.equal(injected(l, "note beta"), 1);
});

test("two concurrent interrupts: two records, two hc interrupts, the agent stays live", async (t) => {
  const l = await launchedScout(t);
  const [a, b] = await Promise.all([
    l.world.owner.messaging.interrupt({ agent: "scout", message: "first redirect" }),
    l.world.owner.messaging.interrupt({ agent: "scout", message: "second redirect" }),
  ]);
  assert.notEqual(expectOk(a).recordId, expectOk(b).recordId);
  assert.equal(records(l, "interrupt").length, 2);
  assert.equal(l.world.w.hc.callsTo("terminal.interrupt").length, 2);
  assert.notEqual(lifecycle(l), "exited");
});

test("resume of a child that is still being stopped is refused while its terminal is live, then works once the stop ends", async (t) => {
  const l = await launchedScout(t);
  const before = runs(l);
  let refused: unknown;
  beforeHc(l.world.w.hc, "kill", async () => {
    refused = await l.world.owner.delegation.resume({ session: l.sessionId, task: "again" });
  });
  expectOk(await l.world.drive(l.world.owner.delegation.stop("scout")));
  const err = expectFailure(refused as never, "label_taken");
  assert.match(err.message, /still running/);
  assert.match(err.action, /stop_agent/);
  assert.equal(runs(l), before, "no second terminal during the stop");
  const resumed = expectOk(
    await l.world.drive(l.world.owner.delegation.resume({ session: l.sessionId, task: "again" })),
  );
  assert.equal(resumed.label, "scout");
  assert.equal(runs(l), before + 1);
  assert.equal((await l.world.liveTerminals()).length, 1, "exactly one live terminal");
});

test("two concurrent resumes of one session: one launches, the other is refused, one new terminal", async (t) => {
  const l = await settledScout(t);
  const before = runs(l);
  const [a, b] = await l.world.drive(
    Promise.all([
      l.world.owner.delegation.resume({ session: "result:scout#1", task: "again A" }),
      l.world.owner.delegation.resume({ session: "result:scout#1", task: "again B" }),
    ]),
  );
  const oks = [a, b].filter((o) => o.ok);
  const fails = [a, b].filter((o) => !o.ok);
  assert.equal(oks.length, 1, JSON.stringify([a, b]));
  assert.equal(fails.length, 1);
  const refused = expectFailure(fails[0]!, "label_taken");
  assert.ok(refused.action.length > 0);
  assert.equal(runs(l) - before, 1, "launched once");
  assert.equal((await l.world.liveTerminals()).length, 1);
});

test("stop while a resume is still launching is refused with not_live and an action; the launch is unharmed", async (t) => {
  const l = await settledScout(t);
  l.world.childMode = "silent";
  // Close on result already killed the finished run's terminal; only later calls count.
  const killsBefore = l.world.w.hc.callsTo("terminal.kill").length;
  const resuming = l.world.owner.delegation.resume({ session: "result:scout#1", task: "again" });
  await l.world.settle();
  const refused = expectFailure(await l.world.owner.delegation.stop("scout"), "not_live");
  assert.match(refused.message, /still starting/);
  assert.match(refused.action, /Retry stop_agent/);
  assert.equal(
    l.world.w.hc.callsTo("terminal.kill").length,
    killsBefore,
    "the stop killed nothing",
  );
  const done = await l.world.drive(resuming);
  expectFailure(done, "startup_timeout");
  assert.deepEqual(await l.world.liveTerminals(), [], "the failed launch rolled back cleanly");
});

test("interrupt during a resume launch is recorded against the new run and never sent to the old terminal", async (t) => {
  const l = await settledScout(t);
  l.world.childMode = "silent";
  const oldRun = l.world.w.store.readState(l.child.mailbox)!.runId;
  // Close on result already interrupted the finished run's terminal; only later calls count.
  const interruptsBefore = l.world.w.hc.callsTo("terminal.interrupt").length;
  const resuming = l.world.owner.delegation.resume({ session: "result:scout#1", task: "again" });
  await l.world.settle();
  const receipt = expectOk(
    await l.world.owner.messaging.interrupt({ agent: "scout", message: "change course" }),
  );
  assert.equal(receipt.hc, undefined, "no key sent to a terminal that is not this run's");
  assert.equal(
    l.world.w.hc.callsTo("terminal.interrupt").length,
    interruptsBefore,
    "the finished terminal of the previous run got no interrupt",
  );
  const stored = records(l, "interrupt");
  assert.equal(stored.length, 1);
  assert.notEqual(stored[0]!.record.runId, oldRun, "bound to the new run");
  await l.world.drive(resuming);
});

test("records written during a launch that rolls back do not leak into the next resume", async (t) => {
  // A steer accepted while a resume launches stays in the mailbox when the launch is rolled back
  // (only the request and its results are deleted). The next successful resume must not inject it,
  // while a steer sent to the live second run is injected once (positive control).
  const l = await settledScout(t);
  l.world.childMode = "silent";
  const resuming = l.world.owner.delegation.resume({ session: "result:scout#1", task: "again" });
  await l.world.settle();
  expectOk(await l.world.owner.messaging.steer({ agent: "scout", message: "ghost steer" }));
  expectFailure(await l.world.drive(resuming), "startup_timeout");
  l.world.childMode = "run";
  expectOk(
    await l.world.drive(
      l.world.owner.delegation.resume({ session: "result:scout#1", task: "real" }),
    ),
  );
  const second = l.world.child("scout");
  await second.startup;
  await l.world.flush(6);
  assert.equal(
    second.session.injections.filter((i) => i.text.includes("ghost steer")).length,
    0,
    JSON.stringify(second.session.injections),
  );
  expectOk(await l.world.owner.messaging.steer({ agent: "scout", message: "live steer" }));
  await l.world.flush(6);
  assert.equal(second.session.injections.filter((i) => i.text.includes("live steer")).length, 1);
});
