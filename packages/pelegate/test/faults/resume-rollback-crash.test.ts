// Faults stream: the owner process crashes during `resume_agent` and during the rollback of a
// failed launch, and hc restarts while the owner is down. A fresh owner starts over the same
// mailbox and hc. Sources: pi-herdsman docs/concepts/lifecycle.md "Restart and recovery", FM-19
// (mid-launch crash), FM-23/37 (never relaunch on its own), R11 (one live terminal per session),
// R17 (another core id: touch nothing).

import assert from "node:assert/strict";
import test from "node:test";
import {
  expectFailure,
  expectOk,
  lifecycleWorld,
  type LifecycleWorld,
} from "../support/lifecycle-world.ts";
import { CrashableOwner, crashSide } from "./support/crash-owner.ts";
import { byRunLabel, crashAt, entryOf, mailboxes, recordsOf } from "./support/crash2-world.ts";

/** An agent that ran once, answered, and whose terminal is gone: resumable as `result:scout#1`. */
async function finishedAgent(world: LifecycleWorld) {
  await world.startOwner();
  const first = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "one" })),
  );
  const child = world.child("scout");
  await child.startup;
  await child.finish("first answer");
  await world.flush();
  // The idle child ends the stop grace early, so close on result has removed the terminal.
  assert.equal(world.w.hc.peek(first.terminalId), undefined, "close on result removed it");
  await world.flush(6);
  assert.equal(world.seenOf("result").length, 1, "the first answer was delivered");
  // The old owner process is the one that dies; the doomed delegation below stands in for it.
  await crashSide(world.owner);
  return { first, child };
}

const resumeRequest = { session: "result:scout#1", task: "two" };

test("owner crash during resume before the run is sent: one resume request kept, exited with a resume action, a retry resumes once", async (t) => {
  const world = lifecycleWorld(t);
  await finishedAgent(world);
  const doomed = new CrashableOwner(world);
  doomed.runFate = "never-sent";
  doomed.delegation.resume(resumeRequest).catch(() => undefined);
  await world.settle();
  assert.equal(doomed.dead, true);
  assert.equal(recordsOf(world, "scout", "request").length, 2, "the resume prompt is on disk");
  assert.equal(entryOf(world, "scout")!.state.lifecycle, "starting");
  assert.equal(world.runs.length, 1, "hc never saw the resume");

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(8);
  assert.equal(world.runs.length, 1, "recovery launches nothing (FM-23/37)");
  assert.equal(mailboxes(world).length, 1, "still one agent");
  assert.equal(recordsOf(world, "scout", "request").length, 2, "prompt neither lost nor doubled");
  const results = recordsOf(world, "scout", "result");
  assert.equal(results.length, 2, "first answer plus one synthetic exit");
  const synthetic = results[1]!.record;
  assert.equal(synthetic.kind === "result" && synthetic.outcome, "exited");
  assert.equal(
    synthetic.kind === "result" && synthetic.requestId,
    recordsOf(world, "scout", "request")[1]!.record.id,
    "answers the resume request, not the first one",
  );
  const recovery = world.seenOf("attention");
  assert.equal(recovery.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.match(recovery[0]!.content, /resume_agent/, "names the action");
  assert.equal(entryOf(world, "scout")!.state.lifecycle, "exited");

  // The action it names works: the same session resumes once, with its own prompt.
  const again = expectOk(await world.drive(fresh.delegation.resume(resumeRequest)));
  const child = world.child("scout");
  assert.equal((await child.startup).status, "ready");
  await world.flush(4);
  assert.equal(world.runs.length, 2, "exactly one new launch");
  assert.equal(child.session.injections.length, 1, "one prompt, not doubled");
  assert.match(child.session.injections[0]!.text, /two/);
  await child.finish("second answer");
  await world.flush(8);
  assert.equal(world.seenOf("result").length, 3, "first answer, synthetic exit, second answer");
  assert.equal(mailboxes(world).length, 1);
  assert.equal(again.label, "scout");
});

test("owner crash during resume with hc answered but the reply lost: the orphaned resume still starts, one child, one prompt, one result", async (t) => {
  const world = lifecycleWorld(t);
  await finishedAgent(world);
  const doomed = new CrashableOwner(world);
  doomed.runFate = "reply-lost";
  doomed.delegation.resume(resumeRequest).catch(() => undefined);
  await world.settle();
  assert.equal(doomed.dead, true);
  assert.equal(world.runs.length, 2, "hc created the resumed terminal");

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  const child = world.child("scout");
  assert.equal((await child.startup).status, "ready");
  await world.flush(8);
  assert.equal(world.runs.length, 2, "no second launch");
  assert.equal((await world.liveTerminals()).length, 1, "one live terminal");
  assert.equal(child.session.injections.length, 1, "the resume prompt arrived once");
  assert.match(child.session.injections[0]!.text, /two/);
  assert.equal(recordsOf(world, "scout", "request").length, 2);
  assert.equal(world.seenOf("result").length, 1, "nothing new before the child answers");

  // A retry of the same resume is refused with the action, never a duplicate.
  const refused = expectFailure(
    await world.drive(fresh.delegation.resume(resumeRequest)),
    "label_taken",
  );
  assert.match(refused.message, /still running this session/);
  assert.match(refused.action, /steer_agent/);
  assert.equal(world.runs.length, 2, "the refused retry launched nothing");

  await child.finish("second answer");
  await world.flush(8);
  assert.equal(
    world.seenOf("result").length,
    2,
    JSON.stringify(world.seen().map((n) => n.content)),
  );
  assert.match(world.seenOf("result")[1]!.content, /second answer/);
  assert.equal(recordsOf(world, "scout", "result").length, 2);
  await world.flush(10);
  assert.equal(world.seenOf("result").length, 2, "never delivered twice");
});

test("owner crash after the resumed child picked up the prompt: reattached, finishes once, not resumed again", async (t) => {
  const world = lifecycleWorld(t);
  await finishedAgent(world);
  const doomed = new CrashableOwner(world);
  expectOk(await world.drive(doomed.delegation.resume(resumeRequest)));
  const child = world.child("scout");
  await child.startup;
  await world.flush(4);
  assert.equal(child.session.injections.length, 1, "the child took the prompt");
  assert.equal(child.session.isIdle(), false, "and is mid-turn");
  doomed.crash();

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  const report = await fresh.recovery.recover();
  assert.deepEqual(report.reattached, ["scout"]);
  assert.deepEqual(report.exited, []);
  await world.flush(6);
  assert.equal(world.seenOf("result").length, 1, "no result is invented for a running child");
  const retry = expectFailure(
    await world.drive(fresh.delegation.resume(resumeRequest)),
    "label_taken",
  );
  assert.match(retry.action, /steer_agent|wait for its result/);

  await child.finish("second answer");
  await world.flush(8);
  assert.equal(world.runs.length, 2);
  assert.equal(child.session.injections.length, 1, "the prompt was not injected twice");
  assert.equal(
    world.seenOf("result").length,
    2,
    JSON.stringify(world.seen().map((n) => n.content)),
  );
  assert.equal(entryOf(world, "scout")!.state.lifecycle, "settled");
});

test("resume of a session whose mailbox is gone fails with the cause and the action, nothing is launched", async (t) => {
  const world = lifecycleWorld(t);
  await finishedAgent(world);
  const entry = entryOf(world, "scout")!;
  world.w.store.remove(entry.mailbox);
  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  // By file path, so the lookup reaches the "no mailbox records this session" check.
  const session = [...world.sessions.byId.values()][0]!.path;
  const error = expectFailure(
    await world.drive(fresh.delegation.resume({ session, task: "two" })),
    "not_found",
  );
  assert.match(error.message, /No retained mailbox records which agent ran session/);
  assert.ok(error.message.length > 0 && error.action.length > 0);
  assert.equal(world.runs.length, 1);
  assert.equal(mailboxes(world).length, 0);
});

// ---- crash while a failed launch is rolled back -------------------------------------------------

test("owner crash as the rollback of a startup timeout begins: the silent terminal is reported with its action and stop_agent clears it", async (t) => {
  const world = lifecycleWorld(t, { childMode: "silent" });
  await world.startOwner();
  await crashSide(world.owner);
  const doomed = new CrashableOwner(world);
  const restore = crashAt(world, doomed, "list", { after: false, when: byRunLabel });
  doomed.delegation
    .delegate({ definition: "scout", task: "job", label: "slow" })
    .catch(() => undefined);
  await world.drive(
    new Promise<void>((resolve) => {
      const poll = (): void => (doomed.dead ? resolve() : void setImmediate(poll));
      poll();
    }),
  );
  restore();
  assert.equal((await world.liveTerminals()).length, 1, "the terminal was not torn down yet");

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  const report = await fresh.recovery.recover();
  assert.deepEqual(report.reattached, ["slow"]);
  const issue = report.issues.find((i) => /never reported that it started/.test(i));
  assert.ok(issue, JSON.stringify(report.issues));
  assert.match(issue, /stop_agent "slow"/, "names the action");
  assert.equal(mailboxes(world).length, 1, "one agent, no duplicate");
  assert.equal(fresh.status.status("slow")?.lifecycle, "starting");

  expectOk(await world.drive(fresh.delegation.stop("slow")));
  await world.flush(6);
  assert.deepEqual(await world.liveTerminals(), [], "no leaked terminal after the action");
  assert.equal(world.seenOf("result").length, 0, "no false success result");
});

test("owner crash after the rollback killed the terminal but before the mailbox was cleaned: exited once, no ghost, label freed by stop", async (t) => {
  const world = lifecycleWorld(t, { childMode: "silent" });
  await world.startOwner();
  await crashSide(world.owner);
  const doomed = new CrashableOwner(world);
  const restore = crashAt(world, doomed, "kill", { after: true });
  doomed.delegation
    .delegate({ definition: "scout", task: "job", label: "slow" })
    .catch(() => undefined);
  await world.drive(
    new Promise<void>((resolve) => {
      const poll = (): void => (doomed.dead ? resolve() : void setImmediate(poll));
      poll();
    }),
  );
  restore();
  assert.deepEqual(await world.liveTerminals(), [], "the kill landed");
  assert.equal(mailboxes(world).length, 1, "the reservation was never cleaned");

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(8);
  assert.deepEqual(await world.liveTerminals(), []);
  assert.equal(mailboxes(world).length, 1, "no duplicate mailbox");
  assert.equal(entryOf(world, "slow")!.state.lifecycle, "exited");
  const results = recordsOf(world, "slow", "result");
  assert.equal(results.length, 1, "one synthetic result");
  const notices = world.seenOf("attention");
  assert.equal(notices.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.match(notices[0]!.content, /slow/);
  assert.equal(fresh.status.status("slow")?.lifecycle, "exited");
  await world.flush(10);
  assert.equal(world.seenOf("attention").length, 1, "told once");
  assert.equal(world.seenOf("result").length, 1, "one synthetic result, delivered once");
  assert.equal(mailboxes(world).length, 1);
});

// A launch whose rollback was cut off by a crash leaves an exited mailbox with no session file.
// Once the owner has been told (the synthetic failure is processed), the label is free again;
// while that result is unprocessed the mailbox, and so the label, is kept.
async function crashedRollback(world: LifecycleWorld) {
  await world.startOwner();
  await crashSide(world.owner);
  const doomed = new CrashableOwner(world);
  const restore = crashAt(world, doomed, "kill", { after: true });
  doomed.delegation
    .delegate({ definition: "scout", task: "job", label: "slow" })
    .catch(() => undefined);
  await world.drive(
    new Promise<void>((resolve) => {
      const poll = (): void => (doomed.dead ? resolve() : void setImmediate(poll));
      poll();
    }),
  );
  restore();
}

test("owner crash mid-rollback of a fresh launch: the label can be reused by the same name", async (t) => {
  const world = lifecycleWorld(t, { childMode: "silent" });
  await crashedRollback(world);
  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(8);
  assert.equal(entryOf(world, "slow")!.state.lifecycle, "exited", "the ghost holds the label");
  world.childMode = "run";
  expectOk(
    await world.drive(
      fresh.delegation.delegate({ definition: "scout", task: "again", label: "slow" }),
    ),
  );
});

test("a crashed-rollback ghost with an unprocessed result keeps its label and its result (negative)", async (t) => {
  const world = lifecycleWorld(t, { childMode: "silent" });
  await crashedRollback(world);
  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(8);
  const entry = entryOf(world, "slow")!;
  const [first] = world.w.store.list(entry.mailbox, ["result"]);
  assert.ok(first, "recovery wrote the synthetic failure");
  // Another request's: a request has one result (#479).
  await world.w.store.append(entry.mailbox, "result", {
    ...first.record,
    id: world.w.ids.uuid(),
    requestId: world.w.ids.uuid(),
  });
  world.childMode = "run";
  expectFailure(
    await world.drive(
      fresh.delegation.delegate({ definition: "scout", task: "again", label: "slow" }),
    ),
    "label_taken",
  );
  assert.equal(world.w.store.list(entry.mailbox, ["result"]).length, 2, "nothing was deleted");
});

test("owner crash as the rollback of a failed resume begins: the prior result survives and stop_agent clears the terminal", async (t) => {
  const world = lifecycleWorld(t);
  await finishedAgent(world);
  world.childMode = "silent";
  const doomed = new CrashableOwner(world);
  const restore = crashAt(world, doomed, "list", { after: false, when: byRunLabel });
  doomed.delegation.resume(resumeRequest).catch(() => undefined);
  await world.drive(
    new Promise<void>((resolve) => {
      const poll = (): void => (doomed.dead ? resolve() : void setImmediate(poll));
      poll();
    }),
  );
  restore();
  assert.equal((await world.liveTerminals()).length, 1, "the resumed terminal still lives");
  assert.equal(recordsOf(world, "scout", "result").length, 1);

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  const report = await fresh.recovery.recover();
  assert.deepEqual(report.reattached, ["scout"]);
  assert.equal(recordsOf(world, "scout", "result").length, 1, "the first answer is untouched");
  assert.equal(mailboxes(world).length, 1);
  expectOk(await world.drive(fresh.delegation.stop("scout")));
  await world.flush(6);
  assert.deepEqual(await world.liveTerminals(), []);
  assert.equal(mailboxes(world).length, 1, "stop keeps the mailbox so the session stays resumable");
});

// `RecoveryService.#stuckLaunch` must not take the previous run's startup.json (a resumed mailbox
// keeps it) as proof the resumed launch started.
test("owner crash mid-rollback of a resume: the silent resumed child is reported with its action", async (t) => {
  const world = lifecycleWorld(t);
  await finishedAgent(world);
  world.childMode = "silent";
  const doomed = new CrashableOwner(world);
  const restore = crashAt(world, doomed, "list", { after: false, when: byRunLabel });
  doomed.delegation.resume(resumeRequest).catch(() => undefined);
  await world.drive(
    new Promise<void>((resolve) => {
      const poll = (): void => (doomed.dead ? resolve() : void setImmediate(poll));
      poll();
    }),
  );
  restore();
  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  const report = await fresh.recovery.recover();
  const issue = report.issues.find((i) => /never reported that it started/.test(i));
  assert.ok(issue, JSON.stringify(report.issues));
  assert.match(issue, /stop_agent "scout"/);
});

// ---- hc restarts while the owner is down --------------------------------------------------------

test("hc restarts under a new core while the owner is down: nothing marked lost or killed, one alert names the cause and action", async (t) => {
  // R17 intentionally refuses to mark anything lost under another core id: a missing terminal
  // proves nothing there. The brief's "vanished panes marked lost" is covered by the next test.
  const world = lifecycleWorld(t);
  await world.startOwner();
  expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "job" })),
  );
  const child = world.child("scout");
  await child.startup;
  await world.flush();
  await crashSide(world.owner);
  world.w.hc.restartCore("core-2");

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  const report = await fresh.recovery.recover();
  assert.deepEqual(report.reattached, []);
  assert.deepEqual(report.exited, [], "not marked exited under an unknown core");
  const issue = report.issues.find((i) => /core-1/.test(i) && /core-2/.test(i));
  assert.ok(issue, JSON.stringify(report.issues));
  assert.match(issue, /Reconnect to the original core, or stop it there/);
  assert.equal(entryOf(world, "scout")!.state.lifecycle !== "exited", true);
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
  assert.equal(world.w.hc.callsTo("terminal.rm").length, 0);
  assert.equal(recordsOf(world, "scout", "result").length, 0, "no synthetic result");
});

test("a pane vanished while the owner was down: that agent is marked exited with cause and action, the surviving pane is reattached", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  for (const label of ["alpha", "beta"])
    expectOk(
      await world.drive(
        world.owner.delegation.delegate({ definition: "scout", task: "job", label }),
      ),
    );
  const alpha = world.child("alpha");
  const beta = world.child("beta");
  await alpha.startup;
  await beta.startup;
  await world.flush();
  await crashSide(world.owner);
  // hc's pane for alpha vanishes (removed) while no owner watches; beta lives on.
  world.w.hc.exit(alpha.terminal.address);
  await world.w.hc.rm(alpha.terminal.address);

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(8);
  assert.equal(entryOf(world, "alpha")!.state.lifecycle, "exited");
  assert.equal(entryOf(world, "beta")!.state.lifecycle !== "exited", true);
  const alphaResults = recordsOf(world, "alpha", "result");
  assert.equal(alphaResults.length, 1);
  assert.equal(recordsOf(world, "beta", "result").length, 0);
  const notices = world.seenOf("attention");
  assert.equal(notices.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.match(notices[0]!.content, /alpha/);
  assert.doesNotMatch(notices[0]!.content, /beta/);
  assert.match(notices[0]!.content, /no longer running|marked exited/, "names the cause");
  assert.match(notices[0]!.content, /resume/, "names the action");
  assert.equal(fresh.status.status("beta")?.liveness, "live", "beta reattached");

  await beta.finish("beta done");
  await world.flush(8);
  assert.equal(
    world.seenOf("result").some((n) => /beta done/.test(n.content)),
    true,
  );
  assert.equal(world.runs.length, 2, "nothing relaunched");
});
