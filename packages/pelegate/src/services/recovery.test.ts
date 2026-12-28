import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import test from "node:test";
import { serviceWorld, type ServiceWorld } from "../../test/support/service-harness.ts";
import { FakeSessions, goneTerminal, launchAgent } from "../../test/support/status-world.ts";
import { agentState, settingsWith } from "../../test/support/store-fixtures.ts";
// pelegate-real-time: recovery races the production clock against real process exits
import { createNodeClock } from "../adapters/node-clock.ts";
import { occupiesSlot } from "../core/capacity.ts";
import { RecoveryService } from "./recovery.ts";
import { agentLabels } from "./shared/hc-labels.ts";

type Patch = Parameters<typeof settingsWith>[0];

function setup(
  t: test.TestContext,
  patch?: Patch,
  worldOptions: Parameters<typeof serviceWorld>[0] = {},
  extra: Partial<ConstructorParameters<typeof RecoveryService>[0]> = {},
) {
  const w = serviceWorld({ settings: settingsWith(patch), ...worldOptions });
  t.after(w.cleanup);
  const sessions = new FakeSessions();
  const refreshed: number[] = [];
  const recovery = new RecoveryService({
    ...w.deps,
    hc: w.hc,
    store: w.store,
    evidence: w.evidence,
    sessions,
    notifier: w.notifier,
    status: {
      refresh: async () => {
        refreshed.push(w.clock.now());
      },
    },
    ...extra,
  });
  return { w, sessions, recovery, refreshed };
}

const results = (w: ServiceWorld, mailbox: string) =>
  w.store.list(mailbox, ["result"]).map((r) => r.record);

/** Runs `fn` while advancing the fake clock, for operations that sleep (terminate). */
async function drive<T>(w: ServiceWorld, fn: () => Promise<T>): Promise<T> {
  let done = false;
  const p = fn().finally(() => (done = true));
  while (!done) await w.clock.advanceAsync(w.settings.delegation.stopGraceMs);
  return p;
}

// -- recover -----------------------------------------------------------------------------------

test("recover: live terminals are reattached by label and left untouched", async (t) => {
  const { w, recovery, refreshed } = setup(t);
  const a = await launchAgent(w, { label: "alpha" });
  const b = await launchAgent(w, { label: "beta", recordTerminal: false });
  const report = await recovery.recover();
  assert.deepEqual(report.reattached, ["alpha", "beta"]);
  assert.deepEqual(report.exited, []);
  assert.deepEqual(report.unknownTerminals, []);
  assert.deepEqual(report.issues, []);
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "running");
  assert.equal(w.store.readState(b.mailbox)?.lifecycle, "running");
  assert.equal(w.notifier.delivered.length, 0);
  assert.equal(refreshed.length, 1, "the status view is refreshed afterwards");
  for (const call of w.hc.callsTo("terminal.list")) {
    assert.equal(call.params.all, true, "finished terminals must be listed (F7)");
    // Reconciliation lists this owner's terminals; the orphan sweep lists this scope's only.
    assert.ok(
      [
        JSON.stringify({ "pelegate.owner": w.identity.sessionId }),
        JSON.stringify({ "pelegate.scope": w.identity.scopeId }),
      ].includes(JSON.stringify(call.params.labels)),
      JSON.stringify(call.params.labels),
    );
    assert.equal("children_of" in call.params, false, "never reconcile by children_of (S1)");
  }
  assert.equal(w.hc.callsTo("terminal.kill").length, 0);
  assert.equal(w.hc.callsTo("terminal.rm").length, 0);
  assert.equal(w.hc.callsTo("terminal.run").length, 2, "only the two test launches");
});

test("recover (S1): a child launched with outlive_parent is found by labels although its parent is gone", async (t) => {
  const { w, recovery } = setup(t);
  const parent = await w.hc.run({
    argv: ["pi"],
    cwd: "/work",
    env: {},
    labels: {},
    outlive_parent: true,
    no_notify: true,
  });
  const a = await launchAgent(w, { parent: parent.address });
  await w.hc.kill(parent.address);
  await w.hc.rm(parent.address);
  assert.equal(w.hc.peek(a.term!.address)?.parent, parent.address, "the stale pointer remains");
  const report = await recovery.recover();
  assert.deepEqual(report.reattached, ["worker"]);
  assert.deepEqual(report.exited, []);
});

test("recover (R5, FM-23): a finished terminal is marked exited with one synthetic result and one resume notice", async (t) => {
  const { w, sessions, recovery } = setup(t);
  const a = await launchAgent(w, {
    label: "alpha",
    state: { piSessionFile: "/s/alpha.jsonl" },
  });
  const b = await launchAgent(w, {
    label: "beta",
    state: { piSessionFile: "/s/beta.jsonl" },
  });
  sessions.add("/s/alpha.jsonl");
  w.hc.exit(a.term!.address, { exit_code: 2 });
  w.hc.exit(b.term!.address);
  const report = await recovery.recover();
  assert.deepEqual(report.exited, ["alpha", "beta"]);
  for (const x of [a, b]) {
    assert.equal(w.store.readState(x.mailbox)?.lifecycle, "exited");
    const [result, ...rest] = results(w, x.mailbox);
    assert.equal(rest.length, 0);
    assert.equal(result?.outcome, "exited");
    assert.equal(result?.requestId, x.requestId);
  }
  assert.equal(w.notifier.delivered.length, 1, "one notice, not one per child");
  const notice = w.notifier.delivered[0]!;
  assert.equal(notice.kind, "attention");
  assert.equal(notice.wake, false);
  assert.match(notice.content, /resume_agent\(\{ session: "\/s\/alpha\.jsonl"/);
  assert.match(notice.content, /beta \(scout\): no session file was found/);
  assert.match(notice.content, /Nothing was resumed automatically/);
  assert.equal(w.hc.callsTo("terminal.run").length, 2, "recovery launches nothing");
});

test("recover: a second run changes nothing and says nothing (idempotent)", async (t) => {
  const { w, recovery } = setup(t);
  const a = await launchAgent(w);
  w.hc.exit(a.term!.address);
  await recovery.recover();
  const again = await recovery.recover();
  assert.deepEqual(again.exited, []);
  assert.equal(results(w, a.mailbox).length, 1);
  assert.equal(w.notifier.delivered.length, 1);
});

test("recover: a terminal hc no longer knows is exited too; a settled agent stays settled with no synthetic result", async (t) => {
  const { w, recovery } = setup(t);
  const gone = await launchAgent(w, { label: "gone" });
  const settled = await launchAgent(w, {
    label: "idle",
    lifecycle: "settled",
    state: { activeRequestId: undefined, completedRequestId: w.ids.uuid() },
  });
  for (const x of [gone, settled]) {
    await w.hc.kill(x.term!.address);
    await w.hc.rm(x.term!.address);
  }
  const report = await recovery.recover();
  assert.deepEqual(report.exited, ["gone"]);
  assert.equal(results(w, gone.mailbox).length, 1);
  assert.deepEqual(results(w, settled.mailbox), []);
  // Its terminal closed after it settled (close on result): it finished, it did not exit.
  assert.equal(w.store.readState(settled.mailbox)?.lifecycle, "settled");
});

test("recover (FM-19): a state written before terminal.run (crash at that step) is exited with its unanswered request", async (t) => {
  const { w, recovery } = setup(t);
  const a = await launchAgent(w, {
    lifecycle: "starting",
    withTerminal: false,
    childAccepted: false,
    state: { activeRequestId: undefined },
  });
  const report = await recovery.recover();
  assert.deepEqual(report.exited, ["worker"]);
  const [result] = results(w, a.mailbox);
  assert.equal(result?.outcome, "exited");
  assert.equal(result?.requestId, a.requestId, "falls back to the latest request");
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "exited");
});

test("recover (FM-19): a labelled live terminal the owner never recorded is reattached; a stalled launch is flagged", async (t) => {
  const { w, recovery } = setup(t);
  await launchAgent(w, {
    lifecycle: "starting",
    recordTerminal: false,
    childAccepted: false,
  });
  const quick = await recovery.recover();
  assert.deepEqual(quick.reattached, ["worker"]);
  assert.deepEqual(quick.issues, [], "still inside the startup window");
  w.clock.advance(w.settings.launch.startupTimeoutMs + 1);
  const stalled = await recovery.recover();
  assert.deepEqual(stalled.reattached, ["worker"]);
  assert.equal(stalled.issues.length, 1);
  assert.match(stalled.issues[0]!, /never reported that it started/);
  assert.match(stalled.issues[0]!, /stop_agent "worker"/);
  assert.equal(w.hc.callsTo("terminal.kill").length, 0, "reported, not killed");
});

test("recover (FM-21): a starting agent whose terminal finished frees its capacity slot", async (t) => {
  const { w, recovery } = setup(t);
  const a = await launchAgent(w, {
    lifecycle: "starting",
    childAccepted: false,
  });
  w.hc.exit(a.term!.address, { exit_code: 1 });
  await recovery.recover();
  const state = w.store.readState(a.mailbox)!;
  assert.equal(state.lifecycle, "exited");
  assert.equal(occupiesSlot({ lifecycle: state.lifecycle, liveness: "finished" }), false);
});

test("recover: labelled terminals with no mailbox state go to unknownTerminals and keep running", async (t) => {
  const { w, recovery } = setup(t);
  const stray = await w.hc.run({
    argv: ["pi"],
    cwd: "/work",
    env: {},
    labels: agentLabels({
      runId: w.ids.uuid(),
      ownerSessionId: w.identity.sessionId,
      scopeId: w.identity.scopeId,
      label: "stray",
    }),
    outlive_parent: true,
    no_notify: true,
  });
  const foreign = await w.hc.run({
    argv: ["pi"],
    cwd: "/work",
    env: {},
    labels: agentLabels({
      runId: w.ids.uuid(),
      ownerSessionId: "someone-else",
      scopeId: "someone-else",
      label: "theirs",
    }),
    outlive_parent: true,
    no_notify: true,
  });
  const report = await recovery.recover();
  assert.deepEqual(report.unknownTerminals, [stray.address]);
  assert.match(report.issues[0]!, /left running/);
  assert.equal(w.hc.peek(stray.address)?.state, "live");
  assert.equal(w.hc.peek(foreign.address)?.state, "live");
  assert.equal(w.hc.callsTo("terminal.kill").length, 0);
});

test("recover (234): one unreadable mailbox is an issue and does not stop its siblings", async (t) => {
  const { w, recovery } = setup(t);
  const bad = await launchAgent(w, { label: "bad" });
  const good = await launchAgent(w, { label: "good" });
  w.hc.exit(good.term!.address);
  writeFileSync(join(bad.mailbox, "state.json"), "{ not json");
  const report = await recovery.recover();
  assert.deepEqual(report.exited, ["good"]);
  assert.equal(report.issues.length >= 1, true);
  assert.ok(report.issues.some((m) => m.includes(bad.mailbox)));
  assert.ok(w.notifier.alerts.some((a) => a.level === "warning" && a.text.includes(bad.mailbox)));
});

test("recover (R13): another owner session's mailboxes are never touched", async (t) => {
  const { w, recovery } = setup(t);
  const theirs = await launchAgent(w, {
    label: "theirs",
    ownerSessionId: "previous-session",
  });
  w.hc.exit(theirs.term!.address);
  const report = await recovery.recover();
  assert.deepEqual(report.exited, []);
  assert.equal(w.store.readState(theirs.mailbox)?.lifecycle, "running");
  assert.deepEqual(results(w, theirs.mailbox), []);
});

test("recover: hc unreachable is a cause-and-action issue, not a throw, and nothing is marked", async (t) => {
  const { w, recovery } = setup(t);
  const a = await launchAgent(w);
  w.hc.exit(a.term!.address);
  w.hc.failAlways("server.status", {
    kind: "connect",
    message: "no hc socket",
  });
  const report = await recovery.recover();
  assert.deepEqual(report.exited, []);
  assert.equal(report.issues.length, 1);
  assert.match(report.issues[0]!, /could not read hc/);
  assert.match(report.issues[0]!, /hc server start/);
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "running");
  assert.deepEqual(results(w, a.mailbox), []);
});

test("recover (R17): another core id leaves the agent alone with an issue, killing and removing nothing", async (t) => {
  const { w, recovery } = setup(t, undefined, { coreId: "core-2" });
  const a = await launchAgent(w, { coreId: "core-1" });
  w.hc.exit(a.term!.address);
  const report = await recovery.recover();
  assert.deepEqual(report.exited, []);
  assert.deepEqual(report.reattached, []);
  assert.match(report.issues[0]!, /core-1/);
  assert.match(report.issues[0]!, /core-2/);
  assert.match(report.issues[0]!, /Reconnect to the original core/);
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "running");
  assert.equal(w.hc.callsTo("terminal.kill").length, 0);
  assert.equal(w.hc.callsTo("terminal.rm").length, 0);
});

test("recover: an aborted signal stops recovery with the abort, not a partial report", async (t) => {
  const { w, recovery } = setup(t);
  await launchAgent(w);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(() => recovery.recover(abort.signal), /abort/i);
});

test("recover: a status refresh that fails does not fail recovery", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const recovery = new RecoveryService({
    ...w.deps,
    hc: w.hc,
    store: w.store,
    evidence: w.evidence,
    sessions: new FakeSessions(),
    notifier: w.notifier,
    status: {
      refresh: async () => {
        throw new Error("status down");
      },
    },
  });
  const report = await recovery.recover();
  assert.deepEqual(report.issues, []);
  assert.ok(
    w.logger.at("warn").some((l) => /status refresh after recovery failed/.test(l.message)),
  );
});

test("recover: traced, and a rejecting Notifier does not fail it", async (t) => {
  const { w, recovery } = setup(t);
  const a = await launchAgent(w);
  w.hc.exit(a.term!.address);
  w.notifier.failDeliveryWith = new Error("pi rejected");
  const report = await recovery.recover();
  assert.deepEqual(report.exited, ["worker"]);
  assert.deepEqual(
    w.trace.of("recovery.recover").map((s) => s.outcome),
    ["ok"],
  );
});

// -- collectGarbage ----------------------------------------------------------------------------

test("gc: stale temp files in every mailbox are swept, fresh ones stay", async (t) => {
  const { w, recovery } = setup(t);
  const agent = await launchAgent(w, { label: "debris" });
  const stale = join(agent.mailbox, ".state.json.aaa.tmp");
  const fresh = join(agent.mailbox, ".state.json.bbb.tmp");
  writeFileSync(stale, "partial");
  writeFileSync(fresh, "being written");
  const old = (w.clock.now() - w.settings.mailbox.retentionMs - 1) / 1000;
  utimesSync(stale, old, old);
  utimesSync(fresh, w.clock.now() / 1000, w.clock.now() / 1000);
  const report = await recovery.collectGarbage();
  assert.deepEqual(report.issues, []);
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(fresh), true);
});

test("gc: settled and exited mailboxes past retention are removed; fresh and running ones stay", async (t) => {
  const { w, recovery } = setup(t);
  const old = w.clock.now() - w.settings.mailbox.retentionMs - 1;
  const settledOld = await launchAgent(w, {
    label: "oldsettled",
    lifecycle: "settled",
    withTerminal: false,
    state: { updatedAt: old, activeRequestId: undefined },
  });
  const exitedOld = await launchAgent(w, {
    label: "oldexited",
    lifecycle: "exited",
    withTerminal: false,
    state: { updatedAt: old, activeRequestId: undefined },
  });
  const settledNew = await launchAgent(w, {
    label: "newsettled",
    lifecycle: "settled",
    withTerminal: false,
    state: { activeRequestId: undefined },
  });
  const running = await launchAgent(w, {
    label: "running",
    state: { updatedAt: old },
  });
  const report = await drive(w, () => recovery.collectGarbage());
  assert.equal(report.removedMailboxes, 2);
  assert.equal(w.store.readState(settledOld.mailbox), undefined);
  assert.equal(w.store.readState(exitedOld.mailbox), undefined);
  assert.ok(w.store.readState(settledNew.mailbox));
  assert.ok(w.store.readState(running.mailbox), "an unsettled mailbox is never collected by age");
  assert.deepEqual(report.issues, []);
});

test("gc (FM-59): evidence is removed past retention unless a live mailbox references it", async (t) => {
  const { w, recovery } = setup(t);
  const kept = await w.evidence.putText("kept.txt", "still referenced");
  const dropped = await w.evidence.putText("dropped.txt", "nobody wants me");
  w.clock.advance(w.settings.mailbox.retentionMs + 1);
  const young = await w.evidence.putText("young.txt", "fresh");
  const a = await launchAgent(w);
  await w.store.append(a.mailbox, "steer", {
    version: 1,
    id: w.ids.uuid(),
    runId: a.runId,
    ownerSessionId: w.identity.sessionId,
    scopeId: w.identity.scopeId,
    label: "worker",
    createdAt: w.clock.now(),
    kind: "steer",
    requestId: a.requestId!,
    text: "see file",
    attachments: [
      {
        type: "file",
        evidenceId: kept.id,
        name: kept.name,
        sha256: kept.sha256,
        bytes: kept.bytes,
      },
    ],
  });
  const report = await recovery.collectGarbage();
  assert.equal(report.removedEvidence, 1);
  assert.equal(await w.evidence.get(dropped.id), undefined);
  assert.ok(await w.evidence.get(kept.id));
  assert.ok(await w.evidence.get(young.id));
});

test("gc: an unreadable mailbox makes evidence cleanup fail closed", async (t) => {
  const { w, recovery } = setup(t);
  const item = await w.evidence.putText("maybe-needed.txt", "x");
  w.clock.advance(w.settings.mailbox.retentionMs + 1);
  const bad = await launchAgent(w);
  writeFileSync(join(bad.mailbox, "state.json"), "garbage");
  const report = await recovery.collectGarbage();
  assert.equal(report.removedEvidence, 0);
  assert.ok(await w.evidence.get(item.id), "the evidence a broken mailbox might name survives");
  assert.ok(report.issues.some((m) => /Evidence cleanup was skipped/.test(m)));
});

test("gc (R18): symlinks in the mailbox and evidence roots are refused; files outside the data root survive", async (t) => {
  const { w, recovery } = setup(t);
  const outside = join(w.dir, "..", `outside-${w.ids.uuid()}`);
  mkdirSync(outside, { recursive: true });
  // The decoy lives outside the world's directory on purpose.
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const decoy = join(outside, "precious.txt");
  writeFileSync(decoy, "do not delete");
  const old = w.clock.now() - w.settings.mailbox.retentionMs - 1;
  writeFileSync(
    join(outside, "state.json"),
    JSON.stringify(
      agentState({
        ownerSessionId: w.identity.sessionId,
        scopeId: w.identity.scopeId,
        lifecycle: "settled",
        runId: w.ids.uuid(),
        updatedAt: old,
      }),
    ),
  );
  const linkName = "0123456789abcdef0123456789abcdef";
  mkdirSync(join(w.dir, "mailboxes"), { recursive: true });
  symlinkSync(outside, join(w.dir, "mailboxes", linkName));
  mkdirSync(join(w.dir, "evidence"), { recursive: true });
  symlinkSync(outside, join(w.dir, "evidence", w.ids.uuid()));
  w.clock.advance(w.settings.mailbox.retentionMs + 1);
  // Driven: the fake clock's turn before the removal attempt never elapses on its own.
  const report = await drive(w, () => recovery.collectGarbage());
  assert.ok(existsSync(decoy), "nothing outside the data root was deleted");
  assert.ok(existsSync(join(outside, "state.json")));
  assert.equal(report.removedMailboxes, 0);
  assert.equal(report.removedEvidence, 0);
  assert.ok(
    report.issues.some((m) => /is a symbolic link/.test(m)),
    "the refusal is reported",
  );
});

// -- orphans -----------------------------------------------------------------------------------

// Its owner had a terminal and hc no longer has it, which proves that owner gone (#26).
async function orphan(w: ServiceWorld, patch: Parameters<typeof launchAgent>[1] = {}) {
  return launchAgent(w, {
    label: "orphan",
    ownerSessionId: "old-session",
    scopeId: "old-session",
    ...("parent" in patch ? {} : { parent: await goneTerminal(w) }),
    ...patch,
  });
}

test("gc (A9): an orphan silent past orphanTtlMs is stopped through the shared terminate and marked exited", async (t) => {
  const { w, recovery } = setup(t);
  const o = await orphan(w);
  const mine = await launchAgent(w, { label: "mine" });
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  const report = await drive(w, () => recovery.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, ["orphan"]);
  assert.equal(w.hc.peek(o.term!.address), undefined, "killed and removed");
  assert.equal(w.store.readState(o.mailbox)?.lifecycle, "exited");
  assert.equal(
    w.hc.peek(mine.term!.address)?.state,
    "live",
    "this owner's own child is never an orphan",
  );
  assert.equal(w.store.readState(mine.mailbox)?.lifecycle, "running");
});

test("gc (FM-20): an orphan whose kill hc did not confirm is not recorded as exited or reclaimed", async (t) => {
  const { w, recovery } = setup(t);
  const o = await orphan(w);
  w.hc.unkillable.add(o.term!.address);
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  const report = await drive(w, () => recovery.collectGarbage());
  assert.equal(w.hc.callsTo("terminal.kill").length, 1);
  assert.deepEqual(report.reclaimedOrphans, []);
  assert.equal(w.store.readState(o.mailbox)?.lifecycle, "running");
  assert.deepEqual(results(w, o.mailbox), []);
  assert.ok(report.issues.some((m) => /still live .* after kill/.test(m)));
});

test("gc (#204): a lease that fails still lets the session reclaim its orphans and reports the cause", async (t) => {
  const { w, recovery } = setup(
    t,
    undefined,
    {},
    {
      lease: {
        runExclusiveSweep: async () => {
          throw new Error("EEXIST: the locks path is a file");
        },
      },
    },
  );
  const agent = await orphan(w, {
    label: "orphan1",
    state: {
      updatedAt: w.clock.now() - w.settings.delegation.orphanTtlMs - 1,
      lastActivityAt: w.clock.now() - w.settings.delegation.orphanTtlMs - 1,
    },
  });
  const report = await drive(w, () => recovery.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, ["orphan1"]);
  assert.equal(w.hc.peek(agent.term!.address), undefined);
  assert.ok(
    report.issues.some((i) =>
      /lease failed \(EEXIST.*Check that the data directory's locks folder is writable/.test(i),
    ),
    report.issues.join("\n"),
  );
});

test("gc (#204): a session that does not hold the lease still reclaims its orphans, and skips the store-wide cleanup", async (t) => {
  // A long interval, so the fake clock that `drive` advances while terminals stop never ages the stamp out.
  const { w, recovery: first } = setup(t, {
    mailbox: { gcIntervalMs: 86_400_000 },
  });
  const lease = w.store;
  const holder = new RecoveryService({
    ...w.deps,
    hc: w.hc,
    store: w.store,
    evidence: w.evidence,
    sessions: new FakeSessions(),
    notifier: w.notifier,
    lease,
  });
  const other = new RecoveryService({
    ...w.deps,
    hc: w.hc,
    store: w.store,
    evidence: w.evidence,
    sessions: new FakeSessions(),
    notifier: w.notifier,
    lease,
  });
  void first;
  const stale = async (label: string) => {
    const agent = await orphan(w, {
      label,
      state: {
        updatedAt: w.clock.now() - w.settings.delegation.orphanTtlMs - 1,
        lastActivityAt: w.clock.now() - w.settings.delegation.orphanTtlMs - 1,
      },
    });
    const file = join(agent.mailbox, ".state.json.aaa.tmp");
    writeFileSync(file, "partial");
    const old = (w.clock.now() - w.settings.mailbox.retentionMs - 1) / 1000;
    utimesSync(file, old, old);
    return { agent, file };
  };
  const one = await stale("orphan1");
  const held = await drive(w, () => holder.collectGarbage());
  assert.deepEqual(held.reclaimedOrphans, ["orphan1"]);
  assert.equal(existsSync(one.file), false, "the lease holder ran the store-wide cleanup");
  // Same interval: a second orphan and a second stale file appear; the other session holds no lease.
  const two = await stale("orphan2");
  const skipped = await drive(w, () => other.collectGarbage());
  assert.deepEqual(skipped.reclaimedOrphans, ["orphan2"], "orphans are per-session safety work");
  assert.equal(w.hc.peek(two.agent.term!.address), undefined);
  assert.equal(existsSync(two.file), true, "store-wide cleanup waits for the next interval");
  assert.ok(w.logger.at("info").some((l) => /store-wide cleanup skipped/.test(l.message)));
  // Next interval: the stamp has aged out, so it runs again.
  w.clock.advance(w.settings.mailbox.gcIntervalMs);
  await drive(w, () => other.collectGarbage());
  assert.equal(existsSync(two.file), false);
});

test("gc (#204): a record written during the sweep that names an old unreferenced snapshot keeps it", async (t) => {
  const { w, recovery } = setup(t);
  const agent = await launchAgent(w, { label: "late" });
  const item = await w.evidence.putText("late.txt", "named late");
  w.clock.advance(w.settings.mailbox.retentionMs + 1);
  // The sweep has read the references (none name the snapshot) when the record lands, before the removal.
  const real = w.evidence.collect.bind(w.evidence);
  w.evidence.collect = async (...args) => {
    await w.store.append(agent.mailbox, "steer", {
      version: 1,
      id: w.ids.uuid(),
      runId: agent.runId,
      ownerSessionId: w.identity.sessionId,
      scopeId: w.identity.scopeId,
      label: "late",
      createdAt: w.clock.now(),
      kind: "steer",
      requestId: agent.requestId ?? w.ids.uuid(),
      text: "see file",
      attachments: [
        {
          type: "file",
          evidenceId: item.id,
          name: item.name,
          sha256: item.sha256,
          bytes: item.bytes,
        },
      ],
    });
    return real(...args);
  };
  const report = await recovery.collectGarbage();
  assert.equal(report.removedEvidence, 0);
  assert.ok(await w.evidence.get(item.id), "the record that names it landed first, so it stays");
});

test("gc (#204 negative control): an old unreferenced snapshot nobody names is removed", async (t) => {
  const { w, recovery } = setup(t);
  const item = await w.evidence.putText("old.txt", "nobody wants it");
  w.clock.advance(w.settings.mailbox.retentionMs + 1);
  assert.equal((await recovery.collectGarbage()).removedEvidence, 1);
  assert.equal(await w.evidence.get(item.id), undefined);
});

test("gc (A9 negative control): an orphan inside its TTL, or with the TTL disabled, is left running", async (t) => {
  const { w, recovery } = setup(t);
  const o = await orphan(w);
  w.clock.advance(w.settings.delegation.orphanTtlMs - 1000);
  assert.deepEqual((await recovery.collectGarbage()).reclaimedOrphans, []);
  assert.equal(w.hc.peek(o.term!.address)?.state, "live");
  const disabled = setup(t, { delegation: { orphanTtlMs: 0 } });
  const o2 = await orphan(disabled.w);
  disabled.w.clock.advance(1_000_000_000);
  assert.deepEqual((await disabled.recovery.collectGarbage()).reclaimedOrphans, []);
  assert.equal(disabled.w.hc.peek(o2.term!.address)?.state, "live");
});

test("gc (A9): an orphan is left running while either its activity or its last state write is recent", async (t) => {
  for (const recent of ["lastActivityAt", "updatedAt"]) {
    const { w, recovery } = setup(t);
    const now = w.clock.now();
    const old = now - w.settings.delegation.orphanTtlMs - 1;
    const o = await orphan(w, {
      state: { updatedAt: old, lastActivityAt: old, [recent]: now },
    });
    const report = await drive(w, () => recovery.collectGarbage());
    assert.deepEqual(report.reclaimedOrphans, [], recent);
    assert.equal(w.hc.peek(o.term!.address)?.state, "live", recent);
  }
});

test("gc (R13): a grandchild whose owner chain leads to this session is not an orphan", async (t) => {
  const { w, recovery } = setup(t);
  await launchAgent(w, { label: "child" }); // piSessionId child-child
  const grand = await launchAgent(w, {
    label: "grand",
    ownerSessionId: "child-child",
  });
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  const report = await drive(w, () => recovery.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, []);
  assert.equal(w.hc.peek(grand.term!.address)?.state, "live");
});

test("gc: an orphan whose launch terminal is still alive elsewhere is left to its other owner", async (t) => {
  const { w, recovery } = setup(t);
  const otherOwnerTerminal = await w.hc.run({
    argv: ["pi"],
    cwd: "/work",
    env: {},
    labels: {},
    outlive_parent: true,
    no_notify: true,
  });
  const o = await orphan(w, { parent: otherOwnerTerminal.address });
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  const report = await drive(w, () => recovery.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, []);
  assert.equal(w.hc.peek(o.term!.address)?.state, "live");
  // Once that owner's terminal is gone, the orphan is reclaimed.
  await w.hc.kill(otherOwnerTerminal.address);
  const after = await drive(w, () => recovery.collectGarbage());
  assert.deepEqual(after.reclaimedOrphans, ["orphan"]);
});

test("gc (#26): a child of an owner outside hc, which hc lists nowhere, is not reaped on silence", async (t) => {
  const { w, recovery } = setup(t);
  const o = await orphan(w, { parent: undefined });
  assert.equal(w.hc.peek(o.term!.address)?.parent ?? undefined, undefined, "owner has no terminal");
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  const report = await drive(w, () => recovery.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, []);
  assert.equal(w.hc.peek(o.term!.address)?.state, "live");
});

test("gc (R3/R17): an orphan launched under another core, or with no recorded core, is neither stopped nor settled", async (t) => {
  const { w, recovery } = setup(t, undefined, { coreId: "core-2" });
  const foreign = await orphan(w, { coreId: "core-1" });
  const unrecorded = await orphan(w, {
    label: "orphan2",
    state: { coreId: undefined },
  });
  // Its terminal is absent from this core's list: that proves nothing on another core.
  await w.hc.kill(foreign.term!.address);
  await w.hc.rm(foreign.term!.address);
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  const report = await drive(w, () => recovery.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, []);
  assert.equal(w.hc.callsTo("terminal.kill").length, 1, "only the test's own kill");
  assert.equal(w.store.readState(foreign.mailbox)?.lifecycle, "running");
  assert.deepEqual(results(w, foreign.mailbox), []);
  assert.equal(w.hc.peek(unrecorded.term!.address)?.state, "live");
});

test("gc (R17 negative control): the same absent orphan on the matching core is settled", async (t) => {
  const { w, recovery } = setup(t);
  const o = await orphan(w);
  await w.hc.kill(o.term!.address);
  await w.hc.rm(o.term!.address);
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  await drive(w, () => recovery.collectGarbage());
  assert.equal(w.store.readState(o.mailbox)?.lifecycle, "exited");
});

test("settle (R5): no synthetic result for a request record that was rolled back", async (t) => {
  const { w, recovery } = setup(t);
  const a = await launchAgent(w);
  w.store.delete(a.mailbox, "request", a.requestId!);
  w.hc.exit(a.term!.address);
  await recovery.recover();
  assert.deepEqual(results(w, a.mailbox), []);
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "exited");
});

test("gc (FM-18/27): an orphan that showed activity after the scan is not stopped", async (t) => {
  const { w, recovery } = setup(t);
  const o = await orphan(w);
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  // The child writes its state between the scan and the stop: simulate with a hc hook on the
  // lookup of this run, which follows the scan (earlier lists come before it).
  const realList = w.hc.list.bind(w.hc);
  let lookups = 0;
  w.hc.list = async (params, signal) => {
    const out = await realList(params, signal);
    if (params.labels?.["pelegate.run"] !== o.runId) return out;
    lookups += 1;
    w.store.writeState(o.mailbox, {
      ...w.store.readState(o.mailbox)!,
      updatedAt: w.clock.now(),
    });
    return out;
  };
  const report = await drive(w, () => recovery.collectGarbage());
  assert.equal(lookups, 1, "the scan took it for silent");
  assert.deepEqual(report.reclaimedOrphans, []);
  assert.equal(w.hc.peek(o.term!.address)?.state, "live");
  assert.equal(w.hc.callsTo("terminal.kill").length, 0);
});

test("gc: an orphan whose terminal is already gone is only marked exited, not counted as stopped", async (t) => {
  const { w, recovery } = setup(t);
  const o = await orphan(w);
  await w.hc.kill(o.term!.address);
  await w.hc.rm(o.term!.address);
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  const report = await drive(w, () => recovery.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, []);
  assert.equal(w.store.readState(o.mailbox)?.lifecycle, "exited");
});

test("gc (#204): a reclaim that settles a mailbox hands evidence usage no scan, so it scans afresh", async (t) => {
  const { w, recovery } = setup(t);
  const o = await orphan(w);
  await w.hc.kill(o.term!.address);
  await w.hc.rm(o.term!.address);
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  const scans = countScans(t, w);
  await drive(w, () => recovery.collectGarbage());
  assert.equal(w.store.readState(o.mailbox)?.lifecycle, "exited", "the reclaim settled it");
  assert.equal(scans(), 3, "mailbox sweep, the reclaim's, and a fresh one for evidence usage");
});

test("gc: an hc failure while reclaiming is an issue, and the other cleanups still ran", async (t) => {
  const { w, recovery } = setup(t);
  const old = w.clock.now() - w.settings.mailbox.retentionMs - 1;
  const settled = await launchAgent(w, {
    label: "oldsettled",
    lifecycle: "settled",
    withTerminal: false,
    state: { updatedAt: old, activeRequestId: undefined },
  });
  await orphan(w);
  w.hc.failAlways("terminal.list", { kind: "connect", message: "no hc" });
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  const report = await drive(w, () => recovery.collectGarbage());
  assert.equal(report.removedMailboxes, 1);
  assert.equal(w.store.readState(settled.mailbox), undefined);
  assert.ok(report.issues.some((m) => /could not be checked/.test(m) && /Check hc/.test(m)));
});

// -- orphan sweep ------------------------------------------------------------------------------

test("sweep: a grandchild left live under an exited owner is fenced, reaped and reported once", async (t) => {
  const { w, recovery } = setup(t, { delegation: { stopGraceMs: 0 } });
  await launchAgent(w, {
    label: "lead",
    lifecycle: "exited",
    withTerminal: false,
  });
  const grand = await launchAgent(w, {
    label: "grand",
    ownerSessionId: "child-lead",
  });
  const deeper = await launchAgent(w, {
    label: "deeper",
    ownerSessionId: "child-grand",
  });
  // Outside this scope: never touched, even with the same dead owner.
  const foreign = await launchAgent(w, {
    label: "foreign",
    ownerSessionId: "child-lead",
    scopeId: "another-scope",
  });
  // Owned by the scope's root session: outlives the root by design, never swept.
  const mine = await launchAgent(w, { label: "mine" });
  await drive(w, () => recovery.recover());
  assert.equal(w.hc.peek(grand.term!.address), undefined, "the orphan is reaped");
  assert.equal(w.hc.peek(deeper.term!.address), undefined, "with its subtree");
  assert.equal(w.hc.peek(foreign.term!.address)?.state, "live");
  assert.equal(w.hc.peek(mine.term!.address)?.state, "live");
  assert.ok(w.store.readState(grand.mailbox)?.stoppingAt !== undefined, "fenced first");
  const alerts = w.notifier.alerts.filter((a) => /orphaned agent/.test(a.text));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.text, /closed 2 orphaned agents: grand, deeper/);
  // A second sweep finds nothing and says nothing.
  await drive(w, () => recovery.recover());
  assert.equal(w.notifier.alerts.filter((a) => /orphaned agent/.test(a.text)).length, 1);
});

test("sweep negative control: a grandchild whose owner still runs is left alone", async (t) => {
  const { w, recovery } = setup(t, { delegation: { stopGraceMs: 0 } });
  await launchAgent(w, { label: "lead" });
  const grand = await launchAgent(w, {
    label: "grand",
    ownerSessionId: "child-lead",
  });
  await drive(w, () => recovery.recover());
  assert.equal(w.hc.peek(grand.term!.address)?.state, "live");
  assert.equal(w.hc.callsTo("terminal.kill").length, 0);
});

test("sweep: a grandchild whose live owner has an unreadable state is left alone until that owner is gone", async (t) => {
  const { w, recovery } = setup(t, { delegation: { stopGraceMs: 0 } });
  const lead = await launchAgent(w, { label: "lead" });
  const grand = await launchAgent(w, {
    label: "grand",
    ownerSessionId: "child-lead",
    parent: lead.term!.address,
  });
  writeFileSync(join(lead.mailbox, "state.json"), "{ not json");
  await drive(w, () => recovery.recover());
  assert.equal(w.hc.peek(grand.term!.address)?.state, "live");
  w.hc.exit(lead.term!.address);
  await drive(w, () => recovery.recover());
  assert.equal(w.hc.peek(grand.term!.address), undefined, "its owner is gone: reaped");
});

test("sweep: GC runs it too and lists the closed agents", async (t) => {
  const { w, recovery } = setup(t, { delegation: { stopGraceMs: 0 } });
  await launchAgent(w, {
    label: "lead",
    lifecycle: "exited",
    withTerminal: false,
  });
  const grand = await launchAgent(w, {
    label: "grand",
    ownerSessionId: "child-lead",
  });
  const report = await drive(w, () => recovery.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, ["grand"]);
  assert.equal(w.hc.peek(grand.term!.address), undefined);
});

test("owner start finishes a stop a restart cut short: fenced live agents are reaped once", async (t) => {
  const { w, recovery } = setup(t, { delegation: { stopGraceMs: 0 } });
  // A crash mid-stop, before this process started: worker and its child fenced, both live.
  const before = w.clock.now() - 1;
  const worker = await launchAgent(w, {
    label: "worker",
    state: { stoppingAt: before },
  });
  const kid = await launchAgent(w, {
    label: "kid",
    ownerSessionId: "child-worker",
    state: { stoppingAt: before, childHarness: "claude" },
  });
  // A fence this process set (a stop it is running now) is left to that stop.
  const current = await launchAgent(w, {
    label: "current",
    state: { stoppingAt: w.clock.now() },
  });
  // Negative control: an unfenced sibling is left running.
  const other = await launchAgent(w, { label: "other" });
  await drive(w, () => recovery.recover());
  assert.equal(w.hc.peek(worker.term!.address), undefined);
  assert.equal(w.hc.peek(kid.term!.address), undefined);
  assert.equal(w.hc.peek(other.term!.address)?.state, "live");
  assert.equal(w.hc.peek(current.term!.address)?.state, "live");
  const alerts = w.notifier.alerts.filter((a) => /finished stopping/.test(a.text));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.text, /2 agents .*: worker, kid/);
  assert.match(
    alerts[0]!.text,
    /other sessions are kept for resume_agent\. kid ran on Claude Code/,
  );
  await drive(w, () => recovery.recover());
  assert.equal(w.notifier.alerts.filter((a) => /finished stopping/.test(a.text)).length, 1);
});

// -- graceful stop of live agents in the sweeps (issue #5) -------------------------------------

test("gc: an orphan is drained with the same signaller, so it is not killed through hc", async (t) => {
  const { w, recovery, signals } = (() => {
    const signals = {
      sent: [] as number[],
      terminals: [] as Array<{ pid?: number | null; address: string }>,
    };
    const s = setup(
      t,
      undefined,
      {},
      {
        signalProcess: (pid) => {
          signals.sent.push(pid);
          const term = signals.terminals.find((x) => x.pid === pid);
          if (term) s.w.clock.setTimeout(() => s.w.hc.exit(term.address), 3000);
          return { sent: true };
        },
      },
    );
    return { ...s, signals };
  })();
  const o = await orphan(w);
  w.hc.setProgram(o.term!.address, "stuck");
  signals.terminals.push(o.term!);
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  const report = await drive(w, () => recovery.collectGarbage());
  assert.deepEqual(report.reclaimedOrphans, ["orphan"]);
  assert.deepEqual(signals.sent, [o.term!.pid]);
  assert.equal(w.hc.calls.filter((c) => c.method === "terminal.kill").length, 0);
});

test("owner start: finishing a cut-short stop drains the fenced agents too; no signaller, no misleading warning", async (t) => {
  const log = {
    sent: [] as number[],
    terminals: [] as Array<{ pid?: number | null; address: string }>,
  };
  let wref: ServiceWorld | undefined;
  const { w, recovery } = setup(
    t,
    { delegation: { stopGraceMs: 1000 } },
    {},
    {
      signalProcess: (pid) => {
        log.sent.push(pid);
        const term = log.terminals.find((x) => x.pid === pid);
        if (term) wref!.clock.setTimeout(() => wref!.hc.exit(term.address), 3000);
        return { sent: true };
      },
    },
  );
  wref = w;
  const before = w.clock.now() - 1;
  const worker = await launchAgent(w, {
    label: "worker",
    state: { stoppingAt: before },
  });
  w.hc.setProgram(worker.term!.address, "stuck");
  log.terminals.push(worker.term!);
  await drive(w, () => recovery.recover());
  assert.deepEqual(log.sent, [worker.term!.pid]);
  assert.equal(w.hc.calls.filter((c) => c.method === "terminal.kill").length, 0);
  assert.equal(w.hc.peek(worker.term!.address), undefined);
  // Negative control: without a signaller the same stop kills through hc and warns about nothing.
  const bare = setup(t, { delegation: { stopGraceMs: 1000 } });
  const b = await launchAgent(bare.w, {
    label: "worker",
    state: { stoppingAt: bare.w.clock.now() - 1 },
  });
  bare.w.hc.setProgram(b.term!.address, "stuck");
  await drive(bare.w, () => bare.recovery.recover());
  assert.equal(bare.w.hc.calls.filter((c) => c.method === "terminal.kill").length, 1);
  assert.equal(
    bare.w.logger.at("warn").some((l) => /gracefully/.test(l.message)),
    false,
  );
});

test("gc (#170): a large sweep gives the event loop a turn between batches, and removes everything", async (t) => {
  const { w, recovery } = setup(t, { mailbox: { gcBatchSize: 5 } });
  const old = w.clock.now() - w.settings.mailbox.retentionMs - 1;
  for (let n = 0; n < 23; n++)
    await launchAgent(w, {
      label: `old${n}`,
      lifecycle: "settled",
      withTerminal: false,
      state: { updatedAt: old, activeRequestId: undefined },
    });
  const sleeps: number[] = [];
  const sleep = w.clock.sleep.bind(w.clock);
  t.mock.method(w.clock, "sleep", (ms: number, signal?: AbortSignal) => {
    sleeps.push(ms);
    return sleep(ms, signal);
  });
  const report = await drive(w, () => recovery.collectGarbage());
  assert.equal(report.removedMailboxes, 23);
  assert.deepEqual(
    sleeps.slice(0, 4),
    [0, 0, 0, 0],
    "the sweep yields every 5 mailboxes while it scans, then before each removal",
  );
  // Four turns while the scan lists 23 mailboxes, four while it reads them, one before each of the 23 removals (#220).
  assert.equal(sleeps.filter((ms) => ms === 0).length, 4 + 4 + 23);
});

test("gc (#170): a timer interleaves with a large sweep, which a single synchronous pass would starve", async (t) => {
  const real = createNodeClock();
  const { w, recovery } = setup(t, { mailbox: { gcBatchSize: 2 } }, {}, { clock: real });
  const old = w.clock.now() - w.settings.mailbox.retentionMs - 1;
  for (let n = 0; n < 11; n++)
    await launchAgent(w, {
      label: `old${n}`,
      lifecycle: "settled",
      withTerminal: false,
      state: { updatedAt: old, activeRequestId: undefined },
    });
  let ticks = 0;
  const timer = setInterval(() => (ticks += 1), 0);
  t.after(() => clearInterval(timer));
  const report = await recovery.collectGarbage();
  clearInterval(timer);
  assert.equal(report.removedMailboxes, 11);
  assert.ok(ticks >= 1, "the interval fired while the sweep was between batches");
});

test("gc (#170): an abort during a yield stops the sweep with the abort, not a cleanup issue", async (t) => {
  const { w, recovery } = setup(t, { mailbox: { gcBatchSize: 1 } });
  const old = w.clock.now() - w.settings.mailbox.retentionMs - 1;
  for (let n = 0; n < 3; n++)
    await launchAgent(w, {
      label: `old${n}`,
      lifecycle: "settled",
      withTerminal: false,
      state: { updatedAt: old, activeRequestId: undefined },
    });
  const controller = new AbortController();
  const done = recovery.collectGarbage(controller.signal);
  const rejected = assert.rejects(done, (error: Error) => error.name === "AbortError");
  controller.abort();
  await rejected;
  assert.ok(w.store.scan().entries.length >= 1, "the sweep stopped part-way");
});

// -- #204: the retention pass's scans yield and are shared ---------------------------------------

/** Another scope than the session's, so the orphan sweep's scoped scan (its own path) skips these mailboxes. */
const OTHER_SCOPE = "scope-other";

/** `n` running mailboxes (nothing to remove, no orphan candidate) on a fake clock. */
async function runningStore(w: ServiceWorld, n: number): Promise<void> {
  for (let i = 0; i < n; i++)
    await launchAgent(w, {
      label: `run${i}`,
      withTerminal: false,
      scopeId: OTHER_SCOPE,
    });
}

/** Counts every store scan the pass takes, however it is spelled (`scan` or its stepped form). */
function countScans(t: test.TestContext, w: ServiceWorld): () => number {
  let calls = 0;
  const store = w.store as unknown as Record<string, (...args: unknown[]) => unknown>;
  // The stepped form when the store has it (`scan` drains it, so counting both would count twice).
  const name = typeof store["scanBatches"] === "function" ? "scanBatches" : "scan";
  const scopeAt = name === "scan" ? 0 : 1;
  const real = store[name]!.bind(w.store);
  t.mock.method(store, name, (...args: unknown[]) => {
    // Only the unscoped, store-wide scans: the orphan sweep's scoped scan is another path.
    if (args[scopeAt] === undefined) calls += 1;
    return real(...args);
  });
  return () => calls;
}

test("gc (#204): the pass's scans give the event loop a turn every gcBatchSize mailboxes", async (t) => {
  const { w, recovery } = setup(t, { mailbox: { gcBatchSize: 3 } });
  await runningStore(w, 12);
  // Mailbox states read since the last turn: the store's synchronous run between two turns.
  let reads = 0;
  let longest = 0;
  const readState = w.store.readState.bind(w.store);
  t.mock.method(w.store, "readState", (...args: Parameters<typeof readState>) => {
    reads += 1;
    return readState(...args);
  });
  const sleep = w.clock.sleep.bind(w.clock);
  let turns = 0;
  t.mock.method(w.clock, "sleep", (ms: number, signal?: AbortSignal) => {
    turns += 1;
    longest = Math.max(longest, reads);
    reads = 0;
    return sleep(ms, signal);
  });
  const report = await drive(w, () => recovery.collectGarbage());
  longest = Math.max(longest, reads);
  assert.deepEqual(report.issues, []);
  assert.ok(turns >= 12, `turns for the event loop: ${turns}`);
  assert.ok(longest <= 3, `most mailbox states read without a turn: ${longest}`);
});

test("gc (#204 negative control): a store of one batch takes no turns in its scans, only the per-mailbox evidence reads do", async (t) => {
  const { w, recovery } = setup(t, { mailbox: { gcBatchSize: 5 } });
  await runningStore(w, 3);
  const sleeps: number[] = [];
  const sleep = w.clock.sleep.bind(w.clock);
  t.mock.method(w.clock, "sleep", (ms: number, signal?: AbortSignal) => {
    sleeps.push(ms);
    return sleep(ms, signal);
  });
  await drive(w, () => recovery.collectGarbage());
  assert.equal(sleeps.length, 2, "three mailboxes: a turn before the 2nd and 3rd evidence read");
});

test("gc (#204): an abort between mailboxes ends the scan with the abort", async (t) => {
  const { w, recovery } = setup(t, { mailbox: { gcBatchSize: 1 } });
  await runningStore(w, 6);
  const controller = new AbortController();
  // The scan reads states inside the store (#346), so the state file read is the probe.
  const readFile = fs.readFileSync as (...args: unknown[]) => unknown;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (...args: unknown[]) => {
    if (basename(String(args[0])) === "state.json" && ++reads === 2) controller.abort();
    return readFile(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  let finished = false;
  const rejected = assert.rejects(
    recovery.collectGarbage(controller.signal),
    (error: Error) => error.name === "AbortError",
  );
  void rejected.finally(() => (finished = true));
  while (!finished) await w.clock.advanceAsync(0);
  await rejected;
  assert.ok(reads < 6, `the scan stopped part-way: ${reads} states read`);
});

test("gc (#204): each mailbox's processed set is read once per side, not once per record", async (t) => {
  const { w, recovery } = setup(t);
  const agent = await launchAgent(w, { label: "busy", withTerminal: false });
  for (let i = 0; i < 6; i++)
    await w.store.append(agent.mailbox, "steer", {
      version: 1,
      id: w.ids.uuid(),
      runId: agent.runId,
      ownerSessionId: w.identity.sessionId,
      scopeId: w.identity.scopeId,
      label: "busy",
      createdAt: w.clock.now(),
      kind: "steer",
      requestId: agent.requestId ?? w.ids.uuid(),
      text: `steer ${i}`,
    });
  await launchAgent(w, { label: "other", withTerminal: false });
  const sets: string[] = [];
  const processedIds = w.store.processedIds.bind(w.store);
  t.mock.method(w.store, "processedIds", (mailbox: string, side: "owner" | "child") => {
    sets.push(`${mailbox}|${side}`);
    return processedIds(mailbox, side);
  });
  const single = t.mock.method(w.store, "isProcessed");
  await drive(w, () => recovery.collectGarbage());
  assert.equal(single.mock.callCount(), 0, "no per-record isProcessed");
  assert.equal(sets.length, 2, "one read of the child set for each of the two mailboxes");
  assert.equal(new Set(sets).size, 2);
});

test("gc (#204): orphan reclaim and the first evidence usage share one scan; the recheck scans afresh", async (t) => {
  const { w, recovery } = setup(t);
  await runningStore(w, 2);
  const scans = countScans(t, w);
  await drive(w, () => recovery.collectGarbage());
  assert.equal(scans(), 2, "mailbox sweep + one scan shared by reclaim and evidence usage");
});

test("gc (#204): an evidence removal adds exactly one more scan, the recheck's", async (t) => {
  const { w, recovery } = setup(t);
  await runningStore(w, 2);
  await w.evidence.putText("old.txt", "nobody wants it");
  w.clock.advance(w.settings.mailbox.retentionMs + 1);
  const scans = countScans(t, w);
  const report = await drive(w, () => recovery.collectGarbage());
  assert.equal(report.removedEvidence, 1);
  assert.equal(scans(), 3, "mailbox sweep, the shared scan, and the recheck before removal");
});

test("gc (#204): with orphan reclaim disabled, evidence usage takes its own scan", async (t) => {
  const { w, recovery } = setup(t, { delegation: { orphanTtlMs: 0 } });
  await runningStore(w, 2);
  const scans = countScans(t, w);
  await drive(w, () => recovery.collectGarbage());
  assert.equal(scans(), 2, "mailbox sweep + evidence usage");
});

test("gc (#204): a scan that reports an issue still stops evidence cleanup, through the shared scan", async (t) => {
  const { w, recovery } = setup(t);
  await runningStore(w, 2);
  const item = await w.evidence.putText("old.txt", "kept: a mailbox is unreadable");
  const broken = w.store.locate(w.identity.scopeId, "broken");
  w.store.claim(broken)();
  writeFileSync(join(broken, "state.json"), "{not json");
  w.clock.advance(w.settings.mailbox.retentionMs + 1);
  const report = await drive(w, () => recovery.collectGarbage());
  assert.equal(report.removedEvidence, 0);
  assert.ok(await w.evidence.get(item.id), "an unreadable mailbox may name it");
  assert.ok(report.issues.some((i) => i.includes("Evidence cleanup was skipped")));
});

test("gc (#204): a mailbox created after the shared scan, naming an old snapshot, still spares it at the recheck", async (t) => {
  const { w, recovery } = setup(t);
  await runningStore(w, 2);
  const item = await w.evidence.putText("late.txt", "named by a mailbox born mid-pass");
  w.clock.advance(w.settings.mailbox.retentionMs + 1);
  // The first usage (from the shared scan) names nothing; the mailbox appears before the removal.
  const real = w.evidence.collect.bind(w.evidence);
  w.evidence.collect = async (...args) => {
    const born = await launchAgent(w, { label: "born", withTerminal: false });
    await w.store.append(born.mailbox, "steer", {
      version: 1,
      id: w.ids.uuid(),
      runId: born.runId,
      ownerSessionId: w.identity.sessionId,
      scopeId: w.identity.scopeId,
      label: "born",
      createdAt: w.clock.now(),
      kind: "steer",
      requestId: born.requestId ?? w.ids.uuid(),
      text: "see file",
      attachments: [
        {
          type: "file",
          evidenceId: item.id,
          name: item.name,
          sha256: item.sha256,
          bytes: item.bytes,
        },
      ],
    });
    return real(...args);
  };
  const report = await drive(w, () => recovery.collectGarbage());
  assert.equal(report.removedEvidence, 0);
  assert.ok(await w.evidence.get(item.id), "the recheck scanned afresh and found the new mailbox");
});

test("gc (#204): the orphan sweep's scan of the session's own scope gives the event loop a turn every gcBatchSize mailboxes", async (t) => {
  const { w, recovery } = setup(t, { mailbox: { gcBatchSize: 3 } });
  for (let i = 0; i < 12; i++) await launchAgent(w, { label: `own${i}`, withTerminal: false });
  let reads = 0;
  let longest = 0;
  const readState = w.store.readState.bind(w.store);
  t.mock.method(w.store, "readState", (...args: Parameters<typeof readState>) => {
    reads += 1;
    return readState(...args);
  });
  const sleep = w.clock.sleep.bind(w.clock);
  t.mock.method(w.clock, "sleep", (ms: number, signal?: AbortSignal) => {
    longest = Math.max(longest, reads);
    reads = 0;
    return sleep(ms, signal);
  });
  const report = await drive(w, () => recovery.collectGarbage());
  longest = Math.max(longest, reads);
  assert.deepEqual(report.issues, []);
  assert.ok(longest <= 3, `most mailbox states read without a turn: ${longest}`);
});

test("recover (#204 negative control): the owner-start orphan sweep keeps its one-pass scope read", async (t) => {
  const { w, recovery } = setup(t, { mailbox: { gcBatchSize: 3 } });
  for (let i = 0; i < 12; i++) await launchAgent(w, { label: `own${i}`, withTerminal: false });
  const sleeps: number[] = [];
  const sleep = w.clock.sleep.bind(w.clock);
  t.mock.method(w.clock, "sleep", (ms: number, signal?: AbortSignal) => {
    sleeps.push(ms);
    return sleep(ms, signal);
  });
  await drive(w, () => recovery.recover());
  assert.equal(sleeps.filter((ms) => ms === 0).length, 0, "no turns taken by the scope scans");
});
