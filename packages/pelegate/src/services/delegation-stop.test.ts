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
} from "../../test/support/delegation-world.ts";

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

test("a stop does not mark a newer run in the same mailbox exited (FM-18)", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const { hc, store, ids } = world.w;
  const a = await world.seed({ label: "worker" });
  hc.setProgram(a.terminal!.address, "stuck");
  const newer = { ...a.state, runId: ids.uuid() };
  const kill = hc.kill.bind(hc);
  hc.kill = (id, signal) => {
    store.writeState(a.mailbox, newer);
    return kill(id, signal);
  };
  expectOk(await drive(world, world.svc.stop("worker")));
  assert.equal(hc.callsTo("terminal.kill").length, 1);
  assert.deepEqual(store.readState(a.mailbox), newer);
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
  let mailbox: string | undefined;
  let fenced = false;
  world.w.hc.kill = async (id, signal) => {
    if (id === late) fenced = world.w.store.readState(mailbox!)?.stoppingAt !== undefined;
    const result = await realKill(id, signal);
    // The kid, still alive while its parent dies, starts one more agent after the first walk.
    if (id === a.terminal!.address) {
      const seeded = await world.seed({ label: "latecomer", owner: "s-kid", depth: 3 });
      late = seeded.terminal!.address;
      mailbox = seeded.mailbox;
    }
    return result;
  };
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(out.stopped, ["worker", "kid", "latecomer"]);
  assert.equal(world.w.hc.peek(late!), undefined, "the latecomer was reaped and removed");
  assert.equal(fenced, true, "it was told of the stop before it was killed, like the first walk's");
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
  // A child that never reports idle keeps the whole grace wait in progress.
  world.w.hc.setProgram(a.terminal!.address, "stuck");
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
  world.w.hc.setProgram(a.terminal!.address, "stuck");
  world.w.hc.setProgram(kid.terminal!.address, "stuck");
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
  const relaunch = () => world.svc.delegate({ definition: "scout", task: "job", label: "one" });
  assert.match(expectFailure(await relaunch(), "label_taken").action, /resume_agent/);
  const mailbox = world.w.store.locate(world.w.identity.scopeId, "one");
  world.w.store.writeState(mailbox, {
    ...world.w.store.readState(mailbox)!,
    childHarness: "claude",
  });
  const claude = expectFailure(await relaunch(), "label_taken");
  assert.match(claude.action, /cannot be resumed/);
  assert.doesNotMatch(claude.action, /resume_agent/);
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

// -- graceful stop and the background-task report (issue #5) ----------------------------------------

const HELD = { count: 3, ids: ["bg1", "bg2", "bg3"] };

/** A signaller that records pids and ends each signalled terminal `afterMs` later (never: undefined). */
function signaller(
  world: Awaited<ReturnType<typeof newWorld>>,
  afterMs: number | undefined,
  terminals: ReadonlyArray<{ pid?: number | null; address: string }> = [],
) {
  const sent: Array<{ pid: number; runId: string }> = [];
  world.signalProcess = (pid, _signal, runId) => {
    sent.push({ pid, runId });
    const term = terminals.find((x) => x.pid === pid);
    if (afterMs !== undefined && term)
      world.w.clock.setTimeout(() => world.w.hc.exit(term.address), afterMs);
    return { sent: true };
  };
  world.rebuild();
  return sent;
}

const killCalls = (world: Awaited<ReturnType<typeof newWorld>>) =>
  world.w.hc.calls.filter((c) => c.method === "terminal.kill").length;

test("stop: a live agent is sent SIGTERM and exits on its own, so it is not killed; the result names its tasks", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker", backgroundTasks: HELD });
  world.w.hc.setProgram(a.terminal!.address, "stuck");
  const sent = signaller(world, 4000, [a.terminal!]);
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(sent, [{ pid: a.terminal!.pid, runId: a.runId }]);
  assert.deepEqual(out.stopped, ["worker"]);
  assert.deepEqual(out.tasks, [{ label: "worker", ...HELD, outcome: "exited" }]);
  assert.deepEqual(out.warnings, []);
  assert.equal(killCalls(world), 0, "hc kill would end the program about 1 s later");
  assert.equal(world.w.store.readState(a.mailbox)?.lifecycle, "exited");
});

test("stop: an agent with no reported tasks drains too (no stale-summary gap) and reports no tasks", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker" });
  world.w.hc.setProgram(a.terminal!.address, "stuck");
  const sent = signaller(world, 1000, [a.terminal!]);
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.equal(sent.length, 1);
  assert.deepEqual(out.tasks, []);
  assert.equal(killCalls(world), 0);
});

test("stop: negative control, without a signaller the agent is killed through hc and the stop still works", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker", backgroundTasks: HELD });
  world.w.hc.setProgram(a.terminal!.address, "stuck");
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.equal(killCalls(world), 1);
  assert.deepEqual(out.tasks, [{ label: "worker", ...HELD, outcome: "killed" }]);
  assert.deepEqual(out.warnings, []);
});

test("stop: a program that ignores SIGTERM is killed after stopTasksGraceMs and the result says so", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({
      delegation: { stopGraceMs: 0, stopVerifyTimeoutMs: 1000, stopTasksGraceMs: 2000 },
    }),
  });
  const a = await world.seed({ label: "worker", backgroundTasks: HELD });
  world.w.hc.setProgram(a.terminal!.address, "stuck");
  signaller(world, undefined);
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(out.stopped, ["worker"]);
  assert.deepEqual(out.tasks, [{ label: "worker", ...HELD, outcome: "killed" }]);
  assert.match(out.warnings.join("\n"), /still live 2000 ms after SIGTERM/);
});

test("stop: stopTasksGraceMs 0 turns draining off", async (t) => {
  const world = await newWorld(t, {
    settings: settingsWith({
      delegation: { stopGraceMs: 0, stopVerifyTimeoutMs: 1000, stopTasksGraceMs: 0 },
    }),
  });
  const a = await world.seed({ label: "worker", backgroundTasks: HELD });
  world.w.hc.setProgram(a.terminal!.address, "stuck");
  const sent = signaller(world, 1000, [a.terminal!]);
  expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(sent, []);
  assert.equal(killCalls(world), 1);
});

test("stop: an agent that had already exited is reported as exited, not killed", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker", backgroundTasks: HELD, terminal: "finished" });
  const sent = signaller(world, undefined);
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(sent, [], "nothing live to signal");
  assert.deepEqual(out.tasks, [{ label: "worker", ...HELD, outcome: "exited" }]);
  assert.equal(killCalls(world), 0);
  void a;
});

test("stop: an agent whose kill is not confirmed is reported with its tasks as unconfirmed", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker", backgroundTasks: HELD });
  world.w.hc.setProgram(a.terminal!.address, "stuck");
  world.w.hc.unkillable.add(a.terminal!.address);
  signaller(world, undefined);
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(out.stopped, []);
  assert.deepEqual(out.tasks, [{ label: "worker", ...HELD, outcome: "unconfirmed" }]);
});

test("stop: agents at one level drain in parallel, so a level costs one drain, not one per agent", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const parent = await world.seed({
    label: "parent",
    sessionId: "s-parent",
    backgroundTasks: HELD,
  });
  const kids = [];
  for (const label of ["a", "b", "c"])
    kids.push(await world.seed({ label, owner: "s-parent", depth: 2, backgroundTasks: HELD }));
  const all = [parent, ...kids];
  for (const s of all) world.w.hc.setProgram(s.terminal!.address, "stuck");
  // Each exits 4 s after SIGTERM: four serial drains would need 16 s; two levels need about 8 s.
  const sent = signaller(
    world,
    4000,
    all.map((s) => s.terminal!),
  );
  const started = world.w.clock.now();
  const out = expectOk(await drive(world, world.svc.stop("parent")));
  const took = world.w.clock.now() - started;
  assert.equal(sent.length, 4);
  assert.ok(took >= 8000 && took < 12000, `two overlapping levels, got ${took} ms`);
  assert.deepEqual(
    out.tasks.map((x) => x.outcome),
    ["exited", "exited", "exited", "exited"],
  );
  assert.equal(killCalls(world), 0);
});

test("stop: a Claude Code agent is reported as one, and its kill warning offers no resume or bg_kill", async (t) => {
  for (const claude of [true, false]) {
    const world = await newWorld(t, {
      settings: settingsWith({
        delegation: { stopGraceMs: 0, stopVerifyTimeoutMs: 1000, stopTasksGraceMs: 2000 },
      }),
    });
    const a = await world.seed({ label: "worker" });
    if (claude)
      world.w.store.writeState(a.mailbox, {
        ...world.w.store.readState(a.mailbox)!,
        childHarness: "claude",
      });
    world.w.hc.setProgram(a.terminal!.address, "stuck");
    world.signalProcess = () => ({ sent: false, reason: "pids are only verified on Linux" });
    world.rebuild();
    const out = expectOk(await drive(world, world.svc.stop("worker")));
    const warnings = out.warnings.join("\n");
    assert.match(warnings, /cannot be shut down gracefully/);
    assert.equal(out.claude, claude ? true : undefined);
    assert.equal(/bg_kill|Resume/.test(warnings), !claude, warnings);
    assert.equal(warnings.includes("Check what it was changing"), claude, warnings);
  }
});

test("stop: the warning about a child that outlives SIGTERM names background tasks only for pi", async (t) => {
  for (const claude of [true, false]) {
    const world = await newWorld(t, {
      settings: settingsWith({
        delegation: { stopGraceMs: 0, stopVerifyTimeoutMs: 1000, stopTasksGraceMs: 2000 },
      }),
    });
    const a = await world.seed({ label: "worker" });
    if (claude)
      world.w.store.writeState(a.mailbox, {
        ...world.w.store.readState(a.mailbox)!,
        childHarness: "claude",
      });
    world.w.hc.setProgram(a.terminal!.address, "stuck");
    world.signalProcess = () => ({ sent: true });
    world.rebuild();
    const warnings = expectOk(await drive(world, world.svc.stop("worker"))).warnings.join("\n");
    assert.match(warnings, /was still live/);
    assert.equal(warnings.includes("background tasks"), !claude, warnings);
    assert.equal(warnings.includes("work it is still running"), claude, warnings);
  }
});
