import assert from "node:assert/strict";
import { test } from "node:test";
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

test("stop stops descendants deepest first, found by owner chain and labels, never by parent", async (t) => {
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
  const killed = world.w.hc.callsTo("terminal.kill").map((c) => c.params.terminal);
  assert.deepEqual(killed, [stray.address, grand.terminal!.address, child.terminal!.address]);
  assert.equal(world.w.hc.peek(bystander.address)?.state, "live");
  assert.equal(world.w.store.readState(grand.mailbox)?.lifecycle, "exited");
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

test("a descendant started while stopping is reported as a survivor (FM-17)", async (t) => {
  const world = await newWorld(t, { settings: fast() });
  const a = await world.seed({ label: "worker", sessionId: "s-worker" });
  const realKill = world.w.hc.kill.bind(world.w.hc);
  world.w.hc.kill = async (id, signal) => {
    const result = await realKill(id, signal);
    await world.w.hc.run({
      argv: ["pi"],
      cwd: WORK_DIR,
      env: {},
      labels: agentLabels({
        runId: world.w.ids.uuid(),
        ownerSessionId: "s-worker",
        scopeId: SCOPE_ID,
        label: "latecomer",
      }),
      outlive_parent: true,
      no_notify: true,
    });
    return result;
  };
  const out = expectOk(await drive(world, world.svc.stop("worker")));
  assert.deepEqual(out.stopped, ["worker"]);
  assert.ok(out.warnings.some((w) => /latecomer.*still live/.test(w)));
  assert.equal(world.w.store.readState(a.mailbox)?.lifecycle, "exited");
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
