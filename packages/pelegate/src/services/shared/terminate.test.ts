import assert from "node:assert/strict";
import test from "node:test";
import { makeHcError } from "../../../test/support/fake-hc.ts";
import { serviceWorld, type ServiceWorld } from "../../../test/support/service-harness.ts";
import { settingsWith } from "../../../test/support/store-fixtures.ts";
import { agentLabels, LABEL_RUN } from "./hc-labels.ts";
import { isTerminated, terminate, type TerminateDeps } from "./terminate.ts";

const RUN = "11111111-1111-4111-8111-111111111111";

async function launch(w: ServiceWorld, program = "pi", runId = RUN) {
  const term = await w.hc.run({
    argv: ["pi"],
    cwd: "/work",
    env: {},
    labels: agentLabels({ runId, ownerSessionId: "o", scopeId: "s", label: "w" }),
    outlive_parent: true,
    no_notify: true,
  });
  w.hc.setProgram(term.address, program as "pi" | "plain" | "stuck");
  return term;
}

const depsOf = (w: ServiceWorld): TerminateDeps => ({
  hc: w.hc,
  clock: w.clock,
  logger: w.logger,
  settings: w.settings,
});

/** Runs `terminate` while advancing the fake clock until it settles. */
async function run(w: ServiceWorld, request: Parameters<typeof terminate>[1]) {
  let done = false;
  const p = terminate(depsOf(w), request).finally(() => (done = true));
  while (!done) await w.clock.advanceAsync(w.settings.delegation.stopGraceMs);
  return p;
}

const methods = (w: ServiceWorld) =>
  w.hc.calls.map((c) => c.method).filter((m) => m.startsWith("terminal.") && m !== "terminal.get");

test("terminate: interrupt, grace, kill, finished, rm in order", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  const r = await run(w, { terminal: term.address, runId: RUN });
  assert.deepEqual(r, { status: "removed", killed: true, warnings: [] });
  assert.deepEqual(methods(w), [
    "terminal.run",
    "terminal.interrupt",
    "terminal.kill",
    "terminal.rm",
  ]);
  assert.equal(w.hc.peek(term.address), undefined);
  assert.equal(isTerminated(r), true);
});

test("terminate: interrupt false skips interrupt and the grace sleep", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  const r = await terminate(depsOf(w), { terminal: term.address, runId: RUN, interrupt: false });
  assert.equal(r.status, "removed");
  assert.equal(methods(w).includes("terminal.interrupt"), false);
});

test("terminate: a terminal that exits on interrupt is not killed, only removed", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "plain");
  const r = await run(w, { terminal: term.address, runId: RUN });
  assert.equal(r.status, "removed");
  assert.equal(r.killed, false);
});

test("terminate: refuses a terminal whose run label differs, and kills nothing", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "stuck", "99999999-9999-4999-8999-999999999999");
  const r = await run(w, { terminal: term.address, runId: RUN });
  assert.equal(r.status, "refused");
  assert.equal(r.killed, false);
  assert.match(r.warnings[0]!, new RegExp(`${LABEL_RUN}=99999999`));
  assert.deepEqual(methods(w), ["terminal.run"]);
  assert.equal(w.hc.peek(term.address)?.state, "live");
  assert.ok(w.logger.at("warn").length >= 1);
});

test("terminate: a relabel during the grace period is caught before kill", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  const p = terminate(depsOf(w), { terminal: term.address, runId: RUN });
  await w.clock.advanceAsync(0);
  await w.hc.label(term.address, { [LABEL_RUN]: "other" });
  await w.clock.advanceAsync(w.settings.delegation.stopGraceMs);
  const r = await p;
  assert.equal(r.status, "refused");
  assert.equal(methods(w).includes("terminal.kill"), false);
});

test("terminate: a different core id refuses; the same core id proceeds", async (t) => {
  const w = serviceWorld({ coreId: "core-b" });
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  const refused = await run(w, { terminal: term.address, runId: RUN, expectedCoreId: "core-a" });
  assert.equal(refused.status, "refused");
  assert.match(refused.warnings[0]!, /core-a.*core-b/);
  assert.equal(w.hc.peek(term.address)?.state, "live");
  const ok = await run(w, { terminal: term.address, runId: RUN, expectedCoreId: "core-b" });
  assert.equal(ok.status, "removed");
});

test("terminate: a missing terminal, or not_found at any step, means already gone", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  assert.equal((await run(w, { terminal: "t404", runId: RUN })).status, "gone");
  const term = await launch(w, "stuck");
  w.hc.failOnce("terminal.kill", { kind: "not_found", message: "gone" });
  const r = await run(w, { terminal: term.address, runId: RUN });
  assert.equal(r.status, "gone");
  const t2 = await launch(w, "stuck");
  w.hc.failOnce("terminal.rm", { kind: "not_found", message: "gone" });
  assert.equal((await run(w, { terminal: t2.address, runId: RUN })).status, "gone");
});

test("terminate: unexpected hc errors become a failed result with cause and action", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  w.hc.failOnce("terminal.kill", { kind: "io", message: "socket reset" });
  const r = await run(w, { terminal: term.address, runId: RUN });
  assert.equal(r.status, "failed");
  assert.match(r.warnings.at(-1)!, /socket reset.*retry stop_agent/);
  assert.equal(isTerminated(r), false);
});

test("terminate: a terminal that never finishes is unverified after the verify timeout", async (t) => {
  const w = serviceWorld({ settings: settingsWith({ delegation: { stopVerifyTimeoutMs: 1000 } }) });
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  const real = w.hc.kill.bind(w.hc);
  // The core acknowledges the kill but the terminal stays live.
  w.hc.kill = async (id) => (await w.hc.get(id))!;
  void real;
  const r = await run(w, { terminal: term.address, runId: RUN });
  assert.equal(r.status, "unverified");
  assert.equal(r.killed, true);
  assert.match(r.warnings.at(-1)!, /delegation\.stopVerifyTimeoutMs/);
  assert.equal(methods(w).includes("terminal.rm"), false);
});

test("terminate: an aborted signal stops the sequence with status aborted", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  const ac = new AbortController();
  const p = terminate(depsOf(w), { terminal: term.address, runId: RUN, signal: ac.signal });
  await w.clock.advanceAsync(0);
  ac.abort();
  const r = await p;
  assert.equal(r.status, "aborted");
  assert.equal(methods(w).includes("terminal.kill"), false);
  assert.equal(w.hc.peek(term.address)?.state, "live");
  void makeHcError;
});

// -- early exit of the grace period -------------------------------------------------------------

const kills = (w: ServiceWorld) => w.hc.callsTo("terminal.kill").length;

/** Starts a stop of a `stuck` terminal and lets it reach the grace wait. */
async function startGrace(w: ServiceWorld, status: Parameters<ServiceWorld["hc"]["setStatus"]>[1]) {
  const term = await launch(w, "stuck");
  w.hc.setStatus(term.address, status);
  const p = terminate(depsOf(w), { terminal: term.address, runId: RUN });
  await w.clock.advanceAsync(0);
  return { term, p };
}

test("terminate: a busy child that goes idle ends the grace early", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const poll = w.settings.launch.statusPollMs;
  const { term, p } = await startGrace(w, { state: "working" });
  await w.clock.advanceAsync(poll);
  assert.equal(kills(w), 0);
  w.hc.setStatus(term.address, { state: "idle" });
  await w.clock.advanceAsync(poll);
  assert.equal(kills(w), 1);
  assert.ok(poll * 3 < w.settings.delegation.stopGraceMs);
  await w.clock.advanceAsync(w.settings.delegation.stopGraceMs);
  assert.equal((await p).status, "removed");
});

test("terminate: no status keeps the full grace", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const { p } = await startGrace(w, null);
  await w.clock.advanceAsync(w.settings.delegation.stopGraceMs - 1);
  assert.equal(kills(w), 0);
  await w.clock.advanceAsync(w.settings.delegation.stopGraceMs);
  assert.equal(kills(w), 1);
  await p;
});

test("terminate: an already idle child (an Esc changes nothing) ends the grace at the first poll", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const poll = w.settings.launch.statusPollMs;
  const { p } = await startGrace(w, { state: "idle" });
  await w.clock.advanceAsync(poll);
  assert.equal(kills(w), 1);
  await w.clock.advanceAsync(w.settings.delegation.stopGraceMs);
  await p;
});

test("terminate: a turn that starts during the grace keeps the wait running", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const poll = w.settings.launch.statusPollMs;
  const { term, p } = await startGrace(w, { state: "idle" });
  w.hc.setStatus(term.address, { state: "working" });
  await w.clock.advanceAsync(poll * 3);
  assert.equal(kills(w), 0);
  await w.clock.advanceAsync(w.settings.delegation.stopGraceMs);
  assert.equal(kills(w), 1);
  await p;
});

test("terminate: a terminal that finishes during the grace ends it early", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const poll = w.settings.launch.statusPollMs;
  const { term, p } = await startGrace(w, { state: "working" });
  w.hc.exit(term.address);
  await w.clock.advanceAsync(poll);
  assert.equal(w.hc.callsTo("terminal.rm").length, 1);
  assert.equal((await p).killed, false);
});

// -- draining: SIGTERM to the program, wait for it to exit, then (only if needed) kill ----------

/** A signalProcess fake that records calls and, on SIGTERM, ends the terminal `afterMs` later. */
function drainDeps(w: ServiceWorld, terminalOf: string, afterMs: number | undefined) {
  const sent: Array<{ pid: number; signal: string }> = [];
  const deps: TerminateDeps = {
    ...depsOf(w),
    signalProcess(pid, signal) {
      sent.push({ pid, signal });
      if (afterMs !== undefined) w.clock.setTimeout(() => w.hc.exit(terminalOf), afterMs);
      return { sent: true };
    },
  };
  return { deps, sent };
}

async function runWith(
  w: ServiceWorld,
  deps: TerminateDeps,
  request: Parameters<typeof terminate>[1],
) {
  let done = false;
  const p = terminate(deps, request).finally(() => (done = true));
  while (!done) await w.clock.advanceAsync(500);
  return p;
}

test("terminate: with drainMs the program is sent SIGTERM and exits on its own, so it is never killed", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  const { deps, sent } = drainDeps(w, term.address, 4000);
  const r = await runWith(w, deps, { terminal: term.address, runId: RUN, drainMs: 10000 });
  assert.deepEqual(r, { status: "removed", killed: false, warnings: [], drained: true });
  assert.deepEqual(sent, [{ pid: term.pid, signal: "SIGTERM" }]);
  assert.equal(methods(w).includes("terminal.kill"), false);
  assert.equal(methods(w).at(-1), "terminal.rm");
});

test("terminate: a relabel during the drain wait is refused, never killed or removed", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  const deps: TerminateDeps = {
    ...depsOf(w),
    signalProcess() {
      // The terminal is reused by another run right after the signal.
      w.clock.setTimeout(() => void w.hc.label(term.address, { [LABEL_RUN]: "other" }), 1000);
      return { sent: true };
    },
  };
  const r = await runWith(w, deps, { terminal: term.address, runId: RUN, drainMs: 10000 });
  assert.equal(r.status, "refused");
  assert.equal(r.killed, false);
  assert.equal(methods(w).includes("terminal.kill"), false);
  assert.equal(methods(w).includes("terminal.rm"), false);
  assert.equal(w.hc.peek(term.address)?.state, "live");
});

test("terminate: negative control, without drainMs the same program is killed and nothing is signalled", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  const { deps, sent } = drainDeps(w, term.address, 4000);
  const r = await runWith(w, deps, { terminal: term.address, runId: RUN });
  assert.equal(r.killed, true);
  assert.equal(r.drained, undefined);
  assert.deepEqual(sent, []);
});

test("terminate: a program that outlasts drainMs is killed afterwards, with a warning naming the setting", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  const { deps, sent } = drainDeps(w, term.address, undefined);
  const r = await runWith(w, deps, { terminal: term.address, runId: RUN, drainMs: 3000 });
  assert.equal(r.status, "removed");
  assert.equal(r.killed, true);
  assert.equal(r.drained, false);
  assert.equal(sent.length, 1);
  assert.match(r.warnings.join("\n"), /still live 3000 ms after SIGTERM[\s\S]*stopTasksGraceMs/);
});

test("terminate: failure classes of draining fall back to kill with cause and action", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  // No signaller wired: nothing to drain with, killed as before, and nothing to warn about.
  const a = await launch(w, "stuck");
  const noSignal = await runWith(w, depsOf(w), { terminal: a.address, runId: RUN, drainMs: 3000 });
  assert.equal(noSignal.killed, true);
  assert.equal(noSignal.drained, undefined);
  assert.deepEqual(noSignal.warnings, []);
  // The signaller refuses (the pid is not proven to be this run's pi): killed, with its reason.
  const d = await launch(w, "stuck", "44444444-4444-4444-8444-444444444444");
  const refusing: TerminateDeps = {
    ...depsOf(w),
    signalProcess: () => ({ sent: false, reason: "pid is not this agent's pi" }),
  };
  const refused = await runWith(w, refusing, {
    terminal: d.address,
    runId: "44444444-4444-4444-8444-444444444444",
    drainMs: 3000,
  });
  assert.equal(refused.killed, true);
  assert.equal(refused.drained, false);
  assert.match(
    refused.warnings[0]!,
    /cannot be shut down gracefully \(pid is not this agent's pi\)[\s\S]*bg_kill/,
  );
  // The signal call throws (EPERM).
  const b = await launch(w, "stuck", "22222222-2222-4222-8222-222222222222");
  const throwing: TerminateDeps = {
    ...depsOf(w),
    signalProcess() {
      throw new Error("EPERM");
    },
  };
  const eperm = await runWith(w, throwing, {
    terminal: b.address,
    runId: "22222222-2222-4222-8222-222222222222",
    drainMs: 3000,
  });
  assert.equal(eperm.killed, true);
  assert.equal(eperm.drained, false);
  assert.match(eperm.warnings.join("\n"), /signalling it failed \(EPERM\)/);
  // hc reports no pid.
  const c = await launch(w, "stuck", "33333333-3333-4333-8333-333333333333");
  const { deps, sent } = drainDeps(w, c.address, 1000);
  const real = w.hc.get.bind(w.hc);
  w.hc.get = async (id, signal) => {
    const got = await real(id, signal);
    return got && id === c.address ? { ...got, pid: null } : got;
  };
  const noPid = await runWith(w, deps, {
    terminal: c.address,
    runId: "33333333-3333-4333-8333-333333333333",
    drainMs: 3000,
  });
  assert.deepEqual(sent, []);
  assert.match(noPid.warnings[0]!, /no usable pid/);
});

test("terminate: a terminal on another machine is never signalled by pid", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  const { deps, sent } = drainDeps(w, term.address, 1000);
  const real = w.hc.get.bind(w.hc);
  // hc addresses remote terminals as machine/tN; only the address matters to the guard.
  const remote = `box/${term.address}`;
  w.hc.get = async (_id, signal) => ({ ...(await real(term.address, signal))!, address: remote });
  w.hc.kill = async () => (await real(term.address))!;
  const r = await runWith(w, deps, {
    terminal: remote,
    runId: RUN,
    drainMs: 3000,
    interrupt: false,
  });
  assert.deepEqual(sent, []);
  assert.match(r.warnings[0]!, /another machine/);
});

test("terminate: pid 1 is never signalled", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const term = await launch(w, "stuck");
  const { deps, sent } = drainDeps(w, term.address, 1000);
  const real = w.hc.get.bind(w.hc);
  w.hc.get = async (id, signal) => {
    const got = await real(id, signal);
    return got ? { ...got, pid: 1 } : got;
  };
  const r = await runWith(w, deps, { terminal: term.address, runId: RUN, drainMs: 3000 });
  assert.deepEqual(sent, []);
  assert.equal(r.killed, true);
  assert.match(r.warnings[0]!, /no usable pid for it \(1\)/);
});
