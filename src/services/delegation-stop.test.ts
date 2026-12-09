import assert from "node:assert/strict";
import { test } from "node:test";
import { childIdentity } from "../../test/support/service-harness.ts";
import type { AgentState } from "../ports/records.ts";
import { agentLabels } from "./shared/hc-labels.ts";
import {
  expectFailure,
  expectOk,
  newWorld,
  SCOPE_ID,
  settingsWith,
  WORK_DIR,
} from "./delegation-world.test.ts";

/** Lets the fake clock run while `pending` settles (stop sleeps through the grace period). */
async function drive<T>(
  world: { w: { clock: { advanceAsync(ms: number): Promise<void> } } },
  pending: Promise<T>,
): Promise<T> {
  let done = false;
  const settled = pending.finally(() => {
    done = true;
  });
  for (let i = 0; i < 200 && !done; i++) await world.w.clock.advanceAsync(100);
  return settled;
}

const fast = () => settingsWith({ delegation: { stopGraceMs: 0, stopVerifyTimeoutMs: 1000 } });

test("stop interrupts, kills, removes after finished, keeps the mailbox and session file, marks exited", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker", sessionFile: "/agent/sessions/w.jsonl" });
  world.w.hc.setProgram(a.terminal!.address, "stuck");
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(out.stopped, ["worker"]);
  assert.deepEqual(out.removed, [a.terminal!.address]);
  assert.equal(out.sessionFile, "/agent/sessions/w.jsonl");
  assert.deepEqual(out.warnings, []);
  const order = world.w.hc.calls
    .map((c) => c.method)
    .filter((m) => /^terminal\.(interrupt|kill|rm)$/.test(m));
  assert.deepEqual(order, ["terminal.interrupt", "terminal.kill", "terminal.rm"]);
  assert.equal(world.w.store.readState(a.mailbox)?.lifecycle, "exited");
  assert.equal(await world.w.hc.get(a.terminal!.address), undefined);
});

test("stop reaps top-down, found by owner chain and labels, never by parent", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const child = await world.seed({ label: "child", sessionId: "s-child" });
  const grand = await world.seed({
    label: "grand",
    owner: "s-child",
    sessionId: "s-grand",
    depth: 2,
  });
  // A terminal with only labels (no mailbox) owned by the grandchild.
  const stray = await world.w.hc.run({
    argv: ["pi"],
    cwd: WORK_DIR,
    env: {},
    labels: agentLabels({
      runId: world.w.ids.uuid(),
      ownerSessionId: "s-grand",
      scopeId: SCOPE_ID,
      label: "stray",
    }),
    outlive_parent: true,
    no_notify: true,
  });
  // Parent pointers are ignored: this terminal names the child as parent but carries no owner label.
  const bystander = await world.w.hc.run({
    argv: ["pi"],
    cwd: WORK_DIR,
    env: {},
    labels: { "pelegate.scope": SCOPE_ID },
    parent: child.terminal!.address,
    outlive_parent: true,
    no_notify: true,
  });
  const out = expectOk(await drive(world, world.svc.stop("child")));
  assert.deepEqual(out.stopped, ["child", "grand", "stray"]);
  // Top-down: a parent is killed before its children, so it cannot respawn what is reaped below it.
  const killed = world.w.hc.callsTo("terminal.kill").map((c) => c.params.terminal);
  assert.deepEqual(killed, [child.terminal!.address, grand.terminal!.address, stray.address]);
  assert.equal(world.w.hc.peek(bystander.address)?.state, "live");
  assert.equal(world.w.store.readState(grand.mailbox)?.lifecycle, "exited");
  // Fenced before anything was killed.
  assert.ok(world.w.store.readState(grand.mailbox)?.stoppingAt !== undefined);
  assert.ok(world.w.store.readState(child.mailbox)?.stoppingAt !== undefined);
});

test("kill sent but finished never arrives: unconfirmed, not marked exited, not listed as stopped (FM-20)", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker" });
  const real = world.w.hc.get.bind(world.w.hc);
  world.w.hc.get = async (id, signal) => {
    const found = await real(id, signal);
    return found ? { ...found, state: "live" } : found;
  };
  const pending = world.svc.stop("worker");
  await world.w.clock.advanceAsync(5000);
  const out = expectOk(await pending);
  assert.deepEqual(out.stopped, []);
  assert.deepEqual(out.removed, []);
  assert.ok(
    out.warnings.some(
      (w) => /kill sent, exit unconfirmed/.test(w) && w.includes(a.terminal!.address),
    ),
  );
  assert.equal(world.w.store.readState(a.mailbox)?.lifecycle, "running");
  assert.equal(world.w.hc.callsTo("terminal.rm").length, 0);
});

test("a terminal relabelled to another run is left alone", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker" });
  await world.w.hc.label(a.terminal!.address, { "pelegate.run": "someone-elses-run" });
  // The world sees no terminal for this run any more, so nothing is killed and the agent counts as gone.
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
  assert.equal(world.w.hc.peek(a.terminal!.address)?.state, "live");
  assert.deepEqual(out.removed, []);
});

test("a different core id refuses the kill (R17)", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker", coreId: "another-core" });
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
  assert.deepEqual(out.stopped, []);
  assert.match(out.warnings.join(" "), /another-core/);
  assert.equal(world.w.hc.peek(a.terminal!.address)?.state, "live");
});

test("R17: no terminal under another core is not proof of death; nothing is marked exited", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const lost = await world.seed({ label: "lost", terminal: "none", coreId: "another-core" });
  const error = expectFailure(await drive(world, world.svc.stop("lost")), "hc_unavailable");
  assert.match(error.message, /another-core|core-1/);
  assert.match(error.action, /original core/);
  assert.equal(world.w.store.readState(lost.mailbox)?.lifecycle, "running");
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
});

test("an already finished or removed agent is a successful, idempotent stop", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const done = await world.seed({ label: "done", terminal: "finished" });
  const out = expectOk(await drive(world, world.svc.stop("done")));
  assert.deepEqual(out.stopped, ["done"]);
  assert.deepEqual(out.removed, [done.terminal!.address]);
  const gone = await world.seed({ label: "gone", terminal: "none" });
  expectOk(await drive(world, world.svc.stop("gone")));
  assert.equal(world.w.store.readState(gone.mailbox)?.lifecycle, "exited");
  expectOk(await drive(world, world.svc.stop("gone")));
});

test("R13: only this owner's agents; unknown labels are not_found with an action", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  await world.seed({ label: "theirs", owner: "other-owner" });
  expectFailure(await drive(world, world.svc.stop("theirs")), "not_found");
  const err = expectFailure(await drive(world, world.svc.stop("nobody")), "not_found");
  assert.match(err.action, /list_agents/);
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
});

test("hc unavailable is reported with the start action; nothing is marked", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker" });
  world.w.hc.failAlways("hello", { kind: "connect", message: "hc is not running" });
  const err = expectFailure(await drive(world, world.svc.stop("worker")), "hc_unavailable");
  assert.match(err.action, /hc server start/);
  assert.equal(world.w.store.readState(a.mailbox)?.lifecycle, "running");
});

test("a grandchild respawned while stopping is reaped, not left as a survivor (FM-17)", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker", sessionId: "s-worker" });
  const b = await world.seed({ label: "kid", owner: "s-worker", sessionId: "s-kid", depth: 2 });
  const realKill = world.w.hc.kill.bind(world.w.hc);
  let late: string | undefined;
  world.w.hc.kill = async (id, signal) => {
    const result = await realKill(id, signal);
    // The kid, still alive while its parent dies, starts one more agent after the first walk.
    if (id === a.terminal!.address) {
      const t2 = await world.w.hc.run({
        argv: ["pi"],
        cwd: WORK_DIR,
        env: {},
        labels: agentLabels({
          runId: world.w.ids.uuid(),
          ownerSessionId: "s-kid",
          scopeId: SCOPE_ID,
          label: "latecomer",
        }),
        outlive_parent: true,
        no_notify: true,
      });
      late = t2.address;
    }
    return result;
  };
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(out.stopped, ["worker", "kid", "latecomer"]);
  assert.equal(world.w.hc.peek(late!), undefined, "the latecomer was reaped and removed");
  assert.deepEqual(
    world.w.hc.callsTo("terminal.kill").map((c) => c.params.terminal),
    [a.terminal!.address, b.terminal!.address, late],
  );
  assert.equal(
    out.warnings.some((w) => /still live/.test(w)),
    false,
  );
});

test("delegation.stopMaxRounds bounds the reap and reports what is pending", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({
      delegation: { stopGraceMs: 0, stopVerifyTimeoutMs: 1000, stopMaxRounds: 2 },
    }),
  });
  await world.seed({ label: "l0", sessionId: "s0" });
  await world.seed({ label: "l1", owner: "s0", sessionId: "s1", depth: 2 });
  const deep = await world.seed({ label: "l2", owner: "s1", sessionId: "s2", depth: 3 });
  const out = expectOk(await drive(world, world.svc.stop("l0")));
  assert.deepEqual(out.stopped, ["l0", "l1"]);
  assert.ok(out.warnings.some((w) => /stopMaxRounds \(2 levels\).*l2/.test(w)));
  assert.equal(world.w.hc.peek(deep.terminal!.address)?.state, "live");
  // Fenced all the same, so it starts nothing more.
  assert.ok(world.w.store.readState(deep.mailbox)?.stoppingAt !== undefined);
});

test("a fenced agent cannot start or resume agents (owner_stopping)", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const self = await world.seed({ label: "self", sessionId: "s-self", terminal: "none" });
  const write = (patch: Partial<AgentState>) => {
    const release = world.w.store.claim(self.mailbox);
    world.w.store.writeState(self.mailbox, { ...self.state, ...patch });
    release();
  };
  world.w.identity = childIdentity(
    { agentDir: world.w.dir, sessionId: "s-self" },
    { mailbox: self.mailbox, runId: self.runId, label: "self" },
  );
  world.w.deps.identity = world.w.identity;
  world.rebuild();
  write({ stoppingAt: world.w.clock.now() });
  const err = expectFailure(
    await world.svc.delegate({ definition: "scout", task: "more" }),
    "owner_stopping",
  );
  assert.match(err.message, /stopping you/);
  assert.match(err.action, /Do not retry/);
  expectFailure(await world.svc.resume({ session: "s-other", task: "more" }), "owner_stopping");
  assert.equal(world.runs.length, 0);
  // Negative control: without the fence the same call gets past the fence check.
  write({});
  const free = await world.svc.delegate({ definition: "scout", task: "more" });
  assert.ok(free.ok || free.error.code !== "owner_stopping");
});

test("abort during stop returns aborted and does not mark exited", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { stopGraceMs: 5000 } }),
  });
  const a = await world.seed({ label: "worker" });
  const controller = new AbortController();
  const pending = world.svc.stop("worker", controller.signal);
  await world.w.clock.advanceAsync(100);
  controller.abort();
  expectFailure(await pending, "aborted");
  assert.equal(world.w.store.readState(a.mailbox)?.lifecycle, "running");
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
});

test("an aborted stop lifts the fence from the agents it did not reap (review P1)", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { stopGraceMs: 5000 } }),
  });
  const a = await world.seed({ label: "worker", sessionId: "s-worker" });
  const kid = await world.seed({ label: "kid", owner: "s-worker", sessionId: "s-kid", depth: 2 });
  const controller = new AbortController();
  const pending = world.svc.stop("worker", controller.signal);
  await world.w.clock.advanceAsync(100);
  assert.ok(world.w.store.readState(kid.mailbox)?.stoppingAt, "fenced while the stop runs");
  controller.abort();
  expectFailure(await pending, "aborted");
  // Left fenced, a live worker would hold its children's results and refuse delegate_agent.
  assert.equal(world.w.store.readState(a.mailbox)?.stoppingAt, undefined);
  assert.equal(world.w.store.readState(kid.mailbox)?.stoppingAt, undefined);
  assert.equal(world.w.hc.peek(a.terminal!.address)?.state, "live");
});

test("stop after a launch frees its slot and the label stays reserved for resume", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({ delegation: { stopGraceMs: 0, maxConcurrentChildren: 1 } }),
  });
  const out = expectOk(
    await world.svc.delegate({ definition: "scout", task: "job", label: "one" }),
  );
  expectFailure(
    await world.svc.delegate({ definition: "scout", task: "job", label: "two" }),
    "capacity",
  );
  expectOk(await drive(world, world.svc.stop("one")));
  expectOk(await world.svc.delegate({ definition: "scout", task: "job", label: "two" }));
  world.w.settings.delegation.maxConcurrentChildren = 8;
  expectFailure(
    await world.svc.delegate({ definition: "scout", task: "job", label: "one" }),
    "label_taken",
  );
  assert.ok(out.sessionId);
});

test("close on result keeps a settled state settled and reaps a live grandchild too", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const kid = await world.seed({ label: "kid", sessionId: "s-kid", lifecycle: "settled" });
  // Somehow still live at close time (the settle barrier should prevent it): it ends too.
  const grand = await world.seed({ label: "grand", owner: "s-kid", sessionId: "s-g", depth: 2 });
  const out = expectOk(await drive(world, world.svc.closeAfterResult("kid", kid.runId)));
  assert.deepEqual(out.stopped, ["kid", "grand"]);
  assert.equal(world.w.hc.peek(kid.terminal!.address), undefined);
  assert.equal(world.w.hc.peek(grand.terminal!.address), undefined);
  assert.equal(world.w.store.readState(kid.mailbox)?.lifecycle, "settled");
  assert.equal(world.w.store.readState(grand.mailbox)?.lifecycle, "exited", "cut short");
});

test("close on result refuses an agent that is not finished or was relaunched", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const busy = await world.seed({ label: "busy" });
  const err = expectFailure(
    await drive(world, world.svc.closeAfterResult("busy", busy.runId)),
    "not_live",
  );
  assert.match(err.message, /no longer finished/);
  const done = await world.seed({ label: "done", lifecycle: "settled" });
  expectFailure(await drive(world, world.svc.closeAfterResult("done", "another-run")), "not_live");
  assert.equal(world.w.hc.callsTo("terminal.kill").length, 0);
  assert.equal(world.w.hc.peek(done.terminal!.address)?.state, "live");
});

// -- background tasks (pi-bg): graceful stop and the report (issue #5) ----------------------------

const HELD = { count: 3, ids: ["bg1", "bg2", "bg3"] };

test("stop: an agent holding background tasks exits on SIGTERM, is not killed, and the result names the tasks", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker", backgroundTasks: HELD });
  world.w.hc.setProgram(a.terminal!.address, "stuck");
  const sent: number[] = [];
  world.signalProcess = (pid) => {
    sent.push(pid);
    world.w.clock.setTimeout(() => world.w.hc.exit(a.terminal!.address), 4000);
  };
  world.rebuild();
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(sent, [a.terminal!.pid]);
  assert.deepEqual(out.stopped, ["worker"]);
  assert.deepEqual(out.tasks, [{ label: "worker", ...HELD, exitedOnItsOwn: true }]);
  assert.deepEqual(out.warnings, []);
  assert.equal(
    world.w.hc.calls.some((c) => c.method === "terminal.kill"),
    false,
    "hc kill would end the program about 1 s later, before pi-bg's grace",
  );
  assert.equal(world.w.store.readState(a.mailbox)?.lifecycle, "exited");
});

test("stop: negative control, an agent without tasks is killed as before and reports none", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker" });
  world.w.hc.setProgram(a.terminal!.address, "stuck");
  const sent: number[] = [];
  world.signalProcess = (pid) => void sent.push(pid);
  world.rebuild();
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(sent, []);
  assert.deepEqual(out.tasks, []);
  assert.equal(
    world.w.hc.calls.some((c) => c.method === "terminal.kill"),
    true,
  );
});

test("stop: a program that ignores SIGTERM is killed after stopTasksGraceMs, and the result says the tasks may have lost their grace", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({
      delegation: { stopGraceMs: 0, stopVerifyTimeoutMs: 1000, stopTasksGraceMs: 2000 },
    }),
  });
  const a = await world.seed({ label: "worker", backgroundTasks: HELD });
  world.w.hc.setProgram(a.terminal!.address, "stuck");
  world.signalProcess = () => {};
  world.rebuild();
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(out.stopped, ["worker"]);
  assert.deepEqual(out.tasks, [{ label: "worker", ...HELD, exitedOnItsOwn: false }]);
  assert.match(out.warnings.join("\n"), /still live 2000 ms after SIGTERM/);
});

test("stop: stopTasksGraceMs 0 turns graceful draining off", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({
      delegation: { stopGraceMs: 0, stopVerifyTimeoutMs: 1000, stopTasksGraceMs: 0 },
    }),
  });
  const a = await world.seed({ label: "worker", backgroundTasks: HELD });
  world.w.hc.setProgram(a.terminal!.address, "stuck");
  const sent: number[] = [];
  world.signalProcess = (pid) => void sent.push(pid);
  world.rebuild();
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(sent, []);
  assert.deepEqual(out.tasks, [{ label: "worker", ...HELD, exitedOnItsOwn: false }]);
});
