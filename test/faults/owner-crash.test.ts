// Faults stream: the owner process crashes (no shutdown, no rollback, no flush) at each stage of a
// delegation and a fresh owner starts over the same mailbox and hc. Sources: pi-herdsman
// docs/concepts/lifecycle.md "Restart and recovery", FM-02 (lost while down), FM-15/16 (parent
// never told), FM-19 (mid-launch crash), FM-23/37 (no relaunch), TODO(notice-receipt).

import assert from "node:assert/strict";
import test from "node:test";
import { MessagingServiceImpl } from "../../src/services/messaging.ts";
import { expectOk, lifecycleWorld, type LifecycleWorld } from "../support/lifecycle-world.ts";
import { CrashableOwner, crashSide } from "./support/crash-owner.ts";

/** The pelegate mailbox entries of the session, as the store sees them. */
function mailboxes(world: LifecycleWorld) {
  return world.w.store.scan(world.w.identity.scopeId).entries;
}

function resultsOf(world: LifecycleWorld, label = "scout") {
  const entry = mailboxes(world).find((e) => e.state.label === label)!;
  return world.w.store.list(entry.mailbox, ["result"]);
}

test("owner crash before terminal.run is sent: marked exited once, no terminal, cause and action named", async (t) => {
  const world = lifecycleWorld(t);
  await world.createOwnerTerminal();
  const doomed = new CrashableOwner(world);
  doomed.runFate = "never-sent";
  const pending = doomed.delegation.delegate({ definition: "scout", task: "job" });
  pending.catch(() => undefined);
  await world.settle();
  assert.equal(doomed.dead, true);
  assert.equal(mailboxes(world).length, 1, "the reservation is on disk");
  assert.equal(mailboxes(world)[0]!.state.lifecycle, "starting");
  assert.deepEqual(await world.knownTerminals(), [], "hc never saw the launch");

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  const report = await fresh.recovery.recover();
  assert.deepEqual(report.reattached, []);
  await world.flush(8);

  assert.deepEqual(await world.knownTerminals(), [], "recovery launches nothing (FM-23/37)");
  assert.equal(mailboxes(world).length, 1, "no duplicate mailbox");
  const results = resultsOf(world);
  assert.equal(results.length, 1, "one synthetic result");
  const record = results[0]!.record;
  assert.equal(record.kind === "result" && record.outcome, "exited", "failure, not success");
  const notices = world.seenOf("result");
  assert.equal(notices.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.match(notices[0]!.content, /exited before it reported a result/, "names the cause");
  assert.match(notices[0]!.content, /no longer lists the terminal/);
  assert.match(notices[0]!.content, /inspect_agent|resume_agent/, "names the action");
  await world.flush(10);
  assert.equal(world.seenOf("result").length, 1, "never delivered twice");
  assert.equal(mailboxes(world)[0]!.state.lifecycle, "exited");
});

test("owner crash with terminal.run answered by hc but the reply lost: one child, result delivered once", async (t) => {
  const world = lifecycleWorld(t);
  await world.createOwnerTerminal();
  const doomed = new CrashableOwner(world);
  doomed.runFate = "reply-lost";
  doomed.delegation.delegate({ definition: "scout", task: "job" }).catch(() => undefined);
  await world.settle();
  assert.equal(doomed.dead, true);
  assert.equal(world.runs.length, 1);

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  const report = await fresh.recovery.recover();
  assert.deepEqual(report.reattached, ["scout"], "found by its labels");
  assert.deepEqual(report.exited, []);
  const child = world.child("scout");
  assert.equal((await child.startup).status, "ready", "the orphaned launch still starts");
  assert.equal((await world.liveTerminals()).length, 1, "one live terminal while it works");
  await child.finish("done anyway");
  await world.flush(8);

  assert.equal(world.runs.length, 1, "no duplicate launch");
  assert.equal(world.children.length, 1, "no duplicate child");
  // Close on result then closes the finished child's terminal; it is not relaunched.
  assert.equal((await world.liveTerminals()).length, 0);
  assert.equal(resultsOf(world).length, 1);
  const results = world.seenOf("result");
  assert.equal(results.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.match(results[0]!.content, /done anyway/);
  await world.flush(10);
  assert.equal(world.seenOf("result").length, 1);
});

test("owner crash after launch, child never started: left running, startup silence reported with the action (FM-19)", async (t) => {
  const world = lifecycleWorld(t, { childMode: "silent" });
  await world.createOwnerTerminal();
  const doomed = new CrashableOwner(world);
  doomed.delegation.delegate({ definition: "scout", task: "job" }).catch(() => undefined);
  await world.settle();
  assert.equal((await world.liveTerminals()).length, 1);
  doomed.crash();

  // Past the startup window the fresh owner reports the silent child instead of guessing.
  world.w.clock.advance(world.settings.launch.startupTimeoutMs + 1);
  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  const report = await fresh.recovery.recover();
  assert.deepEqual(report.reattached, ["scout"]);
  const issue = report.issues.find((i) => /never reported that it started/.test(i));
  assert.ok(issue, JSON.stringify(report.issues));
  assert.match(issue, /stop_agent "scout"/, "names the action");
  assert.equal((await world.liveTerminals()).length, 1, "nothing was killed or relaunched");
  assert.equal(mailboxes(world).length, 1);
  assert.equal(world.seenOf("result").length, 0, "no false result");
  // The action it names works: stop frees the label without a success result.
  expectOk(await world.drive(fresh.delegation.stop("scout")));
  assert.deepEqual(await world.liveTerminals(), []);
});

test("owner crash mid-turn: recovery reattaches, the finishing child is delivered once, no duplicate child", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "long" })),
  );
  const child = world.child("scout");
  await child.startup;
  await world.flush();
  assert.equal(child.session.isIdle(), false, "the child is mid-turn");
  const old = world.owner;
  await crashSide(old);

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  const report = await fresh.recovery.recover();
  assert.deepEqual(report.reattached, ["scout"]);
  assert.deepEqual(report.exited, []);
  await world.flush(4);
  assert.equal(world.seen().length, 0, "nothing to say about a healthy child");

  await child.finish("finished after the crash");
  await world.flush(8);
  assert.equal(world.children.length, 1);
  assert.equal(world.runs.length, 1);
  assert.equal(resultsOf(world).length, 1);
  const results = world.seenOf("result");
  assert.equal(results.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.match(results[0]!.content, /finished after the crash/);
  await world.flush(10);
  assert.equal(world.seenOf("result").length, 1);
  assert.equal(mailboxes(world)[0]!.state.lifecycle, "settled");
});

test("owner crash after the result was written, before it was processed: delivered once on restart", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "job" })),
  );
  const child = world.child("scout");
  await child.startup;
  const old = world.owner;
  await crashSide(old);
  await child.finish("written while nobody listened");
  await world.flush(6);
  assert.equal(world.seen().length, 0, "the dead owner delivers nothing");
  const mailbox = mailboxes(world)[0]!.mailbox;
  assert.equal(resultsOf(world).length, 1);
  assert.equal(
    world.w.store.isProcessed(mailbox, "owner", resultsOf(world)[0]!.record.id),
    false,
    "not processed yet",
  );

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(8);
  const results = world.seenOf("result");
  assert.equal(results.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.match(results[0]!.content, /written while nobody listened/);
  assert.equal(resultsOf(world).length, 1, "no lost or duplicated record");
  assert.equal(world.w.store.isProcessed(mailbox, "owner", resultsOf(world)[0]!.record.id), true);
  // A second restart delivers nothing again.
  await crashSide(fresh);
  const third = world.buildOwner();
  await world.startOwner(third);
  await world.flush(8);
  assert.equal(world.seenOf("result").length, 1, "the processed mark survives the next restart");
});

test("owner crash between deliver and the processed mark: redelivered once, then settled (at-least-once, TODO(notice-receipt))", async (t) => {
  const world = lifecycleWorld(t);
  await world.startOwner();
  expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "job" })),
  );
  const child = world.child("scout");
  await child.startup;
  await crashSide(world.owner);
  await child.finish("the answer");

  // The doomed owner delivers, then dies before markProcessed lands: its store refuses the mark.
  const real = world.w.store;
  const doomedStore = new Proxy(real, {
    get: (target, prop) => {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop === "markProcessed")
        return () => {
          throw new Error("process crashed before the mark");
        };
      return typeof value === "function"
        ? (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, args)
        : value;
    },
  });
  const doomed = new MessagingServiceImpl({
    ...world.w.deps,
    store: doomedStore,
    evidence: world.w.evidence,
    hc: world.w.hc,
    notifier: world.w.notifier,
  });
  await doomed.start();
  await world.flush(4);
  assert.equal(world.seenOf("result").length, 1, "delivered once by the doomed owner");
  await doomed.stop();

  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(8);
  // Documented limit: with no receipt the record is delivered again, the same record, once.
  const results = world.seenOf("result");
  assert.equal(results.length, 2, JSON.stringify(world.seen().map((n) => n.content)));
  assert.equal(results[0]!.content, results[1]!.content, "the same record, not a new one");
  await world.flush(10);
  assert.equal(
    world.seenOf("result").length,
    2,
    "the fresh owner marks it, so a third never comes",
  );
  assert.equal(resultsOf(world).length, 1);
});
