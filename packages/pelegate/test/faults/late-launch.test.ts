// A terminal.run that is cut off while the core stalls (#158): hc may create the terminal only after
// the owner reported the launch failed. The rollback cannot find it, so it revokes the launch in
// the mailbox: the late child finds nothing to start from and runs no task. The states a crashed
// rollback can leave are checked the same way.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { HcRunParams } from "../../src/ports/hc.ts";
import { makeHcError } from "../support/fake-hc.ts";
import {
  expectFailure,
  expectOk,
  lifecycleWorld,
  type LifecycleWorld,
} from "../support/lifecycle-world.ts";
import { definition } from "../support/delegation-world.ts";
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
    /** The mailbox the late child is pointed at. */
    mailbox: () => params!.env.PELEGATE_MAILBOX!,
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
    if (startup.status === "failed") {
      assert.match(startup.message, /may have withdrawn this launch/);
      assert.match(startup.action, /close this terminal/);
    }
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
    assert.equal(existsSync(core.mailbox()), false, "the late child recreates no mailbox");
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
  const outcome = world.w.store.readStartup(before.mailbox);
  assert.equal(outcome?.status, "ready");
  assert.deepEqual(entryOf(world, "scout")!.state, before.state);
  assert.deepEqual(world.w.store.readBootstrap(before.mailbox), bootstrap);
  assert.equal(recordsOf(world, "scout", "request").length, 1);

  const { child, startup } = await core.resume();
  assert.equal(startup.status, "failed");
  if (startup.status === "failed") {
    assert.match(startup.message, /may have withdrawn this launch/);
    assert.match(startup.action, /close this terminal/);
  }
  assert.deepEqual(child.session.injections, []);
  assert.deepEqual(world.w.store.readStartup(before.mailbox), outcome, "the earlier run's outcome");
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
  assert.doesNotMatch(error.action, /Nothing was left running/);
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

/**
 * Calls every tool a kept-mailbox failure names, in the state the failure leaves. The message must
 * name no tool that fails there: inspect_agent cannot read a removed terminal.
 */
async function useNamedTools(
  world: LifecycleWorld,
  error: { message: string; action: string },
  result: boolean,
  harness: "pi" | "claude" = "pi",
) {
  await world.flush(8);
  const text = `${error.message} ${error.action}`;
  assert.deepEqual([...new Set(text.match(/\b[a-z]+(?:_[a-z]+)*_agents?(?:_[a-z]+)?\b/g))].sort(), [
    "list_agents",
    ...(harness === "pi" ? ["read_agent_transcript"] : []),
    ...(result ? [] : ["stop_agent"]),
  ]);
  assert.match(text, /list_agents with include_finished: true/);
  const { inspection, delegation } = world.owner;
  world.w.hc.clearFailures(); // hc answers again by the time the owner acts
  // The world scripts no transcript text; the tool still has to find the agent and its session.
  world.sessions.read = async () => ({
    session: { path: "", sessionId: "child-session", cwd: "/", retired: false },
    entries: [],
    truncated: false,
  });
  if (harness === "pi") {
    assert.match(text, /if a session file was saved/);
    const transcript = expectOk(await world.drive(inspection.transcript("late")));
    assert.equal(transcript.label, "late");
  }
  const listing = expectOk(
    await world.drive(inspection.listAgents(undefined, { includeFinished: true })),
  );
  const agent = listing.agents.find((a) => a.label === "late");
  assert.ok(agent, "list_agents with include_finished shows it");
  if (result) {
    assert.match(text, /result:late message/);
    assert.ok(
      world.seenOf("result").some((n) => n.content.includes("late")),
      "the result message reaches the owner",
    );
  } else expectOk(await world.drive(delegation.stop("late")));
}

// ---- the child ran, but hc's reply to terminal.run was lost ------------------------------------

/** `terminal.run` is performed and its child gets as far as `ran`, then the reply is lost. */
function loseReply(world: LifecycleWorld, ran: "finished" | "failed" | "started") {
  const hc = world.w.hc;
  const run = hc.run.bind(hc);
  hc.run = async (p, signal) => {
    await run(p, signal);
    hc.run = run;
    const child = world.children.at(-1)!;
    await child.startup;
    await world.flush();
    if (ran === "finished") await child.finish("the answer");
    if (ran === "failed") {
      child.session.settle({ aborted: false, error: "boom" });
      await child.runtime.whenIdle();
    }
    child.die();
    await world.settle();
    hc.failAlways("terminal.list", { kind: "timeout", message: "list timed out" });
    throw makeHcError("timeout", "terminal.run exceeded hc.callTimeoutMs", {
      method: "terminal.run",
    });
  };
}

for (const ran of ["finished", "failed", "started"] as const)
  for (const mode of ["launch", "resume"] as const)
    test(`a lost reply after the child ${ran} withdraws nothing (${mode})`, async (t) => {
      const world = await startedWorld(t);
      if (mode === "resume") {
        expectOk(
          await world.drive(
            world.owner.delegation.delegate({ definition: "scout", task: "one", label: "late" }),
          ),
        );
        const first = world.child("late");
        await first.startup;
        await first.finish("first answer");
        await world.flush(8);
      }
      const earlier = mode === "resume" ? 1 : 0;
      loseReply(world, ran);
      const error = expectFailure(
        mode === "resume"
          ? await world.drive(
              world.owner.delegation.resume({ session: "result:late#1", task: "two" }),
            )
          : await delegate(world),
        "launch_failed",
      );
      assert.match(error.message, /had already started/);
      assert.doesNotMatch(error.message, /refuses to start/);
      const entry = entryOf(world, "late");
      assert.ok(entry, "the mailbox is kept");
      assert.equal(recordsOf(world, "late", "request").length, earlier + 1);
      assert.equal(
        recordsOf(world, "late", "result").length,
        earlier + (ran === "started" ? 0 : 1),
        "every result is kept, the previous run's too",
      );
      await useNamedTools(world, error, ran !== "started");
    });

// ---- the reply is lost and hc.list shows the terminal of the run ---------------------------------

type Ran = "nothing" | "finished" | "failed" | "started";

/** `terminal.run` is performed, its child gets as far as `ran`, and only the reply is lost. */
function loseReplyListed(world: LifecycleWorld, ran: Ran, terminal: "finished" | "live") {
  const hc = world.w.hc;
  const run = hc.run.bind(hc);
  hc.run = async (p, signal) => {
    if (ran === "nothing") world.childMode = "silent";
    const made = await run(p, signal);
    hc.run = run;
    world.childMode = "run";
    if (ran !== "nothing") {
      const child = world.children.at(-1)!;
      await child.startup;
      await world.flush();
      if (ran === "finished") await child.finish("the answer");
      if (ran === "failed") {
        child.session.settle({ aborted: false, error: "boom" });
        await child.runtime.whenIdle();
      }
    }
    if (terminal === "finished") hc.exit(made.address);
    await world.settle();
    throw makeHcError("timeout", "terminal.run exceeded hc.callTimeoutMs", {
      method: "terminal.run",
    });
  };
}

async function failListed(
  world: LifecycleWorld,
  mode: "launch" | "resume",
  ran: Ran,
  terminal: "finished" | "live",
) {
  if (mode === "resume") {
    expectOk(
      await world.drive(
        world.owner.delegation.delegate({ definition: "scout", task: "one", label: "late" }),
      ),
    );
    const first = world.child("late");
    await first.startup;
    await first.finish("first answer");
    await world.flush(8);
  }
  loseReplyListed(world, ran, terminal);
  const error = expectFailure(
    mode === "resume"
      ? await world.drive(world.owner.delegation.resume({ session: "result:late#1", task: "two" }))
      : await delegate(world),
    "launch_failed",
  );
  await world.flush(8);
  return error;
}

for (const mode of ["launch", "resume"] as const) {
  const earlier = mode === "resume" ? 1 : 0;

  for (const [ran, terminal] of [
    ["finished", "finished"],
    ["failed", "finished"],
    ["finished", "live"],
    ["failed", "live"],
  ] as const)
    test(`a lost reply keeps the result of a child that ${ran}, terminal ${terminal} (${mode})`, async (t) => {
      const world = await startedWorld(t);
      const error = await failListed(world, mode, ran, terminal);
      assert.match(error.message, /The agent ran/);
      assert.match(error.message, /result is kept and reaches you as a result:late message/);
      assert.doesNotMatch(error.message, /refuses to start|nothing is left|runs no task/);
      await useNamedTools(world, error, true);
      assert.equal(recordsOf(world, "late", "result").length, earlier + 1);
      assert.equal(world.seenOf("result").length, earlier + 1, "the owner gets the result");
      assert.equal((await world.knownTerminals()).length, 0, "the terminal is cleaned up");
    });

  test(`a lost reply after a child that only started and ended keeps its mailbox (${mode})`, async (t) => {
    const world = await startedWorld(t);
    const error = await failListed(world, mode, "started", "finished");
    assert.match(error.message, /The agent ran/);
    assert.match(error.message, /It left no result/);
    await useNamedTools(world, error, false);
    assert.equal(recordsOf(world, "late", "request").length, earlier + 1);
  });

  test(`a terminal that ended before its child wrote anything is cleaned up (${mode})`, async (t) => {
    const world = await startedWorld(t);
    const error = await failListed(world, mode, "nothing", "finished");
    assert.doesNotMatch(error.message, /The agent ran/);
    assert.equal((await world.knownTerminals()).length, 0);
    if (mode === "launch") assert.equal(mailboxes(world).length, 0);
    else {
      assert.equal(recordsOf(world, "late", "request").length, 1);
      assert.equal(recordsOf(world, "late", "result").length, 1);
      assert.equal(entryOf(world, "late")!.state.lifecycle, "settled");
    }
  });
}

test("a result the owner wrote for a missing child is no sign that it ran", async (t) => {
  const world = await startedWorld(t);
  const hc = world.w.hc;
  hc.run = async (p) => {
    const mailbox = p.env.PELEGATE_MAILBOX!;
    const state = world.w.store.readState(mailbox)!;
    await world.w.store.append(mailbox, "result", {
      version: 1,
      kind: "result",
      id: world.w.ids.uuid(),
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      scopeId: state.scopeId,
      label: state.label,
      createdAt: 1,
      completedAt: 1,
      requestId: state.activeRequestId!,
      piSessionId: state.piSessionId,
      outcome: "exited",
      text: "the agent exited",
    });
    hc.failAlways("terminal.list", { kind: "timeout", message: "list timed out" });
    throw makeHcError("timeout", "terminal.run exceeded hc.callTimeoutMs", {
      method: "terminal.run",
    });
  };
  const error = expectFailure(await delegate(world), "launch_failed");
  assert.match(error.message, /refuses to start/);
  assert.equal(mailboxes(world).length, 0);
});

test("a mailbox that cannot be checked for a started child is kept", async (t) => {
  const world = await startedWorld(t);
  stall(world);
  world.w.store.readStartup = () => {
    throw new Error("disk gone");
  };
  const error = expectFailure(await delegate(world), "launch_failed");
  assert.match(error.message, /could not be read to rule that out: disk gone/);
  assert.match(error.message, /check the pelegate data directory/);
  assert.match(error.message, /may have run/);
  assert.doesNotMatch(error.message, /The agent ran|left no result/);
  assert.match(error.action, /list_agents with include_finished: true/);
  expectOk(await world.owner.inspection.listAgents(undefined, { includeFinished: true }));
  assert.equal(mailboxes(world).length, 1);
});

test("an abort with a child holding the mailbox does not say that nothing is left running", async (t) => {
  const world = await startedWorld(t);
  const controller = new AbortController();
  const hc = world.w.hc;
  const run = hc.run.bind(hc);
  hc.run = async (p, signal) => {
    await run(p, signal);
    await world.children.at(-1)!.startup;
    hc.failAlways("terminal.list", { kind: "timeout", message: "list timed out" });
    controller.abort();
    throw makeHcError("timeout", "terminal.run exceeded hc.callTimeoutMs", {
      method: "terminal.run",
    });
  };
  const error = expectFailure(await delegate(world, controller.signal), "aborted");
  assert.match(error.message, /already holds the mailbox/);
  assert.match(error.action, /cleanup steps/);
  assert.doesNotMatch(error.action, /Nothing was left running/);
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

// ---- what does and does not show that a child ran --------------------------------------------------

/** `terminal.run` is performed with a child that does nothing; `then` writes what it left. */
function silentRun(
  world: LifecycleWorld,
  then: (mailbox: string, terminal: string) => Promise<void>,
) {
  const hc = world.w.hc;
  const run = hc.run.bind(hc);
  hc.run = async (p, signal) => {
    world.childMode = "silent";
    const made = await run(p, signal);
    hc.run = run;
    world.childMode = "run";
    await then(p.env.PELEGATE_MAILBOX!, made.address);
    return made;
  };
}

function writeReady(world: LifecycleWorld, mailbox: string, model: string) {
  const state = world.w.store.readState(mailbox)!;
  world.w.store.writeStartup(mailbox, {
    version: 1,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    scopeId: state.scopeId,
    label: state.label,
    at: world.w.clock.now(),
    status: "ready",
    echo: { model, sessionId: "child-session" },
  });
}

async function writeRecord(
  world: LifecycleWorld,
  mailbox: string,
  kind: "ask" | "ownerMessage" | "approvalRequest",
) {
  const state = world.w.store.readState(mailbox)!;
  const base = {
    version: 1 as const,
    id: world.w.ids.uuid(),
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    scopeId: state.scopeId,
    label: state.label,
    createdAt: world.w.clock.now(),
    requestId: state.activeRequestId!,
  };
  const piSessionId = "child-session";
  if (kind === "ask")
    await world.w.store.append(mailbox, kind, { ...base, kind, piSessionId, question: "may I?" });
  else if (kind === "ownerMessage")
    await world.w.store.append(mailbox, kind, { ...base, kind, piSessionId, text: "found it" });
  else
    await world.w.store.append(mailbox, kind, {
      ...base,
      kind,
      toolName: "bash",
      args: {},
      expiresAt: world.w.clock.now() + 1,
    });
}

for (const kind of ["ask", "ownerMessage", "approvalRequest"] as const)
  for (const failure of ["echo mismatch", "abort", "startup timeout"] as const)
    test(`a ${kind} record keeps the mailbox after a ${failure}`, async (t) => {
      const world = await startedWorld(t);
      const controller = new AbortController();
      silentRun(world, async (mailbox) => {
        await writeRecord(world, mailbox, kind);
        if (failure === "echo mismatch") writeReady(world, mailbox, "another-model");
        if (failure === "abort") controller.abort();
      });
      const error = expectFailure(
        await delegate(world, controller.signal),
        failure === "abort"
          ? "aborted"
          : failure === "startup timeout"
            ? "startup_timeout"
            : "launch_failed",
      );
      assert.match(error.message, new RegExp(`it wrote a record of kind ${kind}`));
      assert.equal(mailboxes(world).length, 1);
    });

test("a ready outcome alone is no sign after a run that was not cut off", async (t) => {
  const world = await startedWorld(t);
  silentRun(world, async (mailbox, terminal) => {
    writeReady(world, mailbox, "another-model");
    world.w.hc.exit(terminal);
  });
  const error = expectFailure(await delegate(world), "launch_failed");
  assert.match(error.message, /wrong model/);
  assert.doesNotMatch(error.message, /The agent ran/);
  assert.equal(mailboxes(world).length, 0);
});

test("a terminal id the child recorded keeps the mailbox of a cut-off run", async (t) => {
  const world = await startedWorld(t);
  const hc = world.w.hc;
  silentRun(world, async (mailbox, terminal) => {
    const state = world.w.store.readState(mailbox)!;
    world.w.store.writeState(mailbox, { ...state, terminalId: terminal });
    hc.exit(terminal);
    throw makeHcError("timeout", "terminal.run exceeded hc.callTimeoutMs", {
      method: "terminal.run",
    });
  });
  const error = expectFailure(await delegate(world), "launch_failed");
  assert.match(error.message, /it recorded terminal/);
  assert.equal(mailboxes(world).length, 1);
});

for (const mode of ["launch", "resume"] as const)
  test(`a child that failed startup and ended never ran (${mode})`, async (t) => {
    const world = await startedWorld(t);
    if (mode === "resume") {
      expectOk(
        await world.drive(
          world.owner.delegation.delegate({ definition: "scout", task: "one", label: "late" }),
        ),
      );
      const first = world.child("late");
      await first.startup;
      await first.finish("first answer");
      await world.flush(8);
    }
    const hc = world.w.hc;
    const run = hc.run.bind(hc);
    let status: string | undefined;
    let mailbox = "";
    hc.run = async (p, signal) => {
      hc.run = run;
      mailbox = p.env.PELEGATE_MAILBOX!;
      // The model check fails after the claim and the bootstrap, so the outcome is written.
      world.childMode = "silent";
      const made = await run(p, signal);
      world.childMode = "run";
      const state = world.w.store.readState(mailbox)!;
      world.w.store.writeStartup(mailbox, {
        version: 1,
        runId: state.runId,
        ownerSessionId: state.ownerSessionId,
        scopeId: state.scopeId,
        label: state.label,
        at: world.w.clock.now(),
        status: "failed",
        stage: "definition",
        error: "wrong model",
      });
      world.w.store.writeState(mailbox, { ...state, terminalId: made.address });
      status = world.w.store.readStartup(mailbox)?.status;
      hc.exit(made.address);
      throw makeHcError("timeout", "terminal.run exceeded hc.callTimeoutMs", {
        method: "terminal.run",
      });
    };
    const error = expectFailure(
      mode === "resume"
        ? await world.drive(
            world.owner.delegation.resume({ session: "result:late#1", task: "two" }),
          )
        : await delegate(world),
      "launch_failed",
    );
    assert.equal(status, "failed");
    assert.doesNotMatch(error.message, /The agent ran|may have run/);
    if (mode === "launch") {
      assert.equal(existsSync(mailbox), false);
      expectOk(await delegate(world));
    } else assert.equal(entryOf(world, "late")!.state.lifecycle, "settled");
  });

test("a withdrawn resume's late child of another version leaves the earlier outcome", async (t) => {
  const world = await startedWorld(t);
  expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "one" })),
  );
  const first = world.child("scout");
  await first.startup;
  await first.finish("first answer");
  await world.flush(8);
  const { mailbox } = entryOf(world, "scout")!;
  // pelegate was updated since the first run, so the restored bootstrap names another version.
  world.w.store.writeBootstrap(mailbox, {
    ...world.w.store.readBootstrap(mailbox)!,
    pelegateVersion: "0.0.1",
  });
  const outcome = world.w.store.readStartup(mailbox);
  const core = stall(world);
  expectFailure(
    await world.drive(world.owner.delegation.resume({ session: "result:scout#1", task: "two" })),
    "launch_failed",
  );
  const { child, startup } = await core.resume();
  assert.equal(startup.status, "failed");
  assert.deepEqual(child.session.injections, []);
  assert.deepEqual(world.w.store.readStartup(mailbox), outcome);
});

for (const ran of ["finished", "started"] as const)
  test(`a kept Claude Code child names no transcript tool (${ran})`, async (t) => {
    const world = await startedWorld(t);
    world.catalog.defs.set("claudey", definition("claudey", { harness: "claude" }));
    loseReplyListed(world, ran, "finished");
    const error = expectFailure(
      await world.drive(
        world.owner.delegation.delegate({ definition: "claudey", task: "job", label: "late" }),
      ),
      "launch_failed",
    );
    assert.match(error.message, /The agent ran/);
    await useNamedTools(world, error, ran === "finished", "claude");
  });
