// A terminal.run that is cut off while the core stalls (#158): hc may create the terminal only after
// the owner reported the launch failed. The rollback cannot find it, so it revokes the launch in
// the mailbox: the late child finds nothing to start from and runs no task. The states a crashed
// rollback can leave are checked the same way.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { HcRunParams } from "../../src/ports/hc.ts";
import { makeHcError } from "../support/fake-hc.ts";
import {
  expectFailure,
  expectOk,
  lifecycleWorld,
  type LifecycleWorld,
} from "../support/lifecycle-world.ts";
import { entryOf, mailboxes, recordsOf } from "./support/crash2-world.ts";

/** hc stalls: the next `terminal.run` times out unperformed; `resume` then performs it, late. */
function stall(world: LifecycleWorld, options: { list?: "fails" | "answers" } = {}) {
  const hc = world.w.hc;
  const run = hc.run.bind(hc);
  let params: HcRunParams | undefined;
  hc.run = async (p, signal) => {
    if (p.env.PELEGATE_MAILBOX === undefined || params !== undefined) return run(p, signal);
    params = p;
    if (options.list !== "answers")
      hc.failAlways("terminal.list", {
        kind: "timeout",
        message: "list timed out",
      });
    throw makeHcError("timeout", "terminal.run exceeded hc.callTimeoutMs", {
      method: "terminal.run",
    });
  };
  return {
    async resume() {
      hc.clearFailures();
      await run(params!);
      const child = world.children.at(-1)!;
      const startup = await world.drive(child.startup);
      await world.flush(6);
      return { child, startup };
    },
  };
}

async function startedWorld(t: TestContext) {
  const world = lifecycleWorld(t);
  await world.startOwner();
  return world;
}

const delegate = (world: LifecycleWorld, signal?: AbortSignal) =>
  world.drive(
    world.owner.delegation.delegate({ definition: "scout", task: "job", label: "late" }, signal),
  );

for (const list of ["fails", "answers"] as const)
  test(`a late terminal of a failed launch starts nothing (hc.list ${list})`, async (t) => {
    const world = await startedWorld(t);
    const core = stall(world, { list });
    const error = expectFailure(await delegate(world), "launch_failed");
    const { child, startup } = await core.resume();
    assert.deepEqual(child.session.injections, [], "the task never reached the model");
    assert.equal(startup.status, "failed");
    assert.match(error.message, /refuses to start/);
    assert.match(error.message, /hc list/);
    assert.match(error.message, /pelegate\.run=/);
    assert.doesNotMatch(error.message, /Cleanup is incomplete/);
    assert.deepEqual(
      world.w.logger.at("warn").filter((l) => /release the mailbox claim/.test(l.message)),
      [],
      "removing the mailbox under its claim releases cleanly",
    );
    assert.match(startup.status === "failed" ? startup.message : "", /no bootstrap record/);
    assert.equal(mailboxes(world).length, 0, "no agent appeared");
    assert.equal(world.seenOf("result").length, 0);
    // The label is free: the retry runs, and only it.
    const retry = expectOk(await delegate(world));
    await world.flush(6);
    assert.equal(retry.label, "late");
    assert.equal(world.child("late").session.injections.length, 1);
  });

test("a late terminal of a failed resume starts nothing and the previous state is kept", async (t) => {
  const world = await startedWorld(t);
  expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "one" })),
  );
  const first = world.child("scout");
  await first.startup;
  await first.finish("first answer");
  await world.flush(8);
  const before = entryOf(world, "scout")!;
  const bootstrap = world.w.store.readBootstrap(before.mailbox);

  const core = stall(world);
  const error = expectFailure(
    await world.drive(world.owner.delegation.resume({ session: "result:scout#1", task: "two" })),
    "launch_failed",
  );
  assert.match(error.message, /refuses to start/);
  assert.deepEqual(entryOf(world, "scout")!.state, before.state);
  assert.deepEqual(world.w.store.readBootstrap(before.mailbox), bootstrap);
  assert.equal(recordsOf(world, "scout", "request").length, 1);

  const { child, startup } = await core.resume();
  assert.equal(startup.status, "failed");
  assert.deepEqual(child.session.injections, []);
  assert.deepEqual(entryOf(world, "scout")!.state, before.state);
  assert.equal(recordsOf(world, "scout", "result").length, 1);
});

test("an aborted launch that hc has not performed yet is revoked too", async (t) => {
  const world = await startedWorld(t);
  const controller = new AbortController();
  const core = stall(world);
  const stalled = world.w.hc.run.bind(world.w.hc);
  world.w.hc.run = (p, signal) => {
    controller.abort();
    return stalled(p, signal);
  };
  const error = expectFailure(await delegate(world, controller.signal), "aborted");
  assert.match(error.message, /refuses to start/);
  assert.doesNotMatch(error.action, /Nothing was left running/);
  world.w.hc.run = stalled;
  const { child, startup } = await core.resume();
  assert.equal(startup.status, "failed");
  assert.deepEqual(child.session.injections, []);
});

test("a child that already holds the mailbox is not revoked, and the failure says it runs", async (t) => {
  const world = await startedWorld(t);
  const hc = world.w.hc;
  const run = hc.run.bind(hc);
  hc.run = async (p, signal) => {
    await run(p, signal);
    if (p.env.PELEGATE_MAILBOX === undefined) throw new Error("unexpected run");
    await world.children.at(-1)!.startup;
    hc.failAlways("terminal.list", {
      kind: "timeout",
      message: "list timed out",
    });
    throw makeHcError("timeout", "terminal.run exceeded hc.callTimeoutMs", {
      method: "terminal.run",
    });
  };
  const error = expectFailure(await delegate(world), "launch_failed");
  assert.match(error.message, /already holds the mailbox/);
  assert.match(error.message, /stop_agent/);
  assert.doesNotMatch(error.message, /refuses to start/);
  assert.ok(entryOf(world, "late"), "the running child keeps its mailbox");
});

test("a revocation that cannot be written is reported, not claimed", async (t) => {
  const world = await startedWorld(t);
  stall(world);
  world.w.store.remove = () => {
    throw new Error("disk full");
  };
  const error = expectFailure(await delegate(world), "launch_failed");
  assert.match(error.message, /could not be revoked.*disk full/s);
  assert.match(error.message, /stop_agent/);
  assert.doesNotMatch(error.message, /refuses to start/);
});

// ---- the states a rollback that crashes partway leaves (the throw stops it at that step) ----------

for (const step of ["writeBootstrap", "writeState"] as const)
  test(`a resume rollback cut off at ${step} leaves a late child nothing to run`, async (t) => {
    const world = await startedWorld(t);
    expectOk(
      await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "one" })),
    );
    const first = world.child("scout");
    await first.startup;
    await first.finish("first answer");
    await world.flush(8);
    const core = stall(world);
    const store = world.w.store;
    const real = store[step].bind(store) as (...args: unknown[]) => void;
    let writes = 0;
    Object.assign(store, {
      // The launch writes each record once; the second write is the rollback's.
      [step]: (...args: unknown[]) => {
        if (++writes > 1) throw new Error("owner died here");
        real(...args);
      },
    });
    expectFailure(
      await world.drive(
        world.owner.delegation.resume({
          session: "result:scout#1",
          task: "two",
        }),
      ),
      "launch_failed",
    );
    Object.assign(store, { [step]: real });
    const { child } = await core.resume();
    assert.deepEqual(child.session.injections, []);
  });

test("a removal cut off after state.json leaves a late child nothing to run", async (t) => {
  const world = await startedWorld(t);
  const core = stall(world);
  world.w.store.remove = (mailbox) => {
    rmSync(join(mailbox, "state.json"));
    throw new Error("owner died here");
  };
  expectFailure(await delegate(world), "launch_failed");
  const { child, startup } = await core.resume();
  assert.equal(startup.status, "failed");
  assert.deepEqual(child.session.injections, []);
});
