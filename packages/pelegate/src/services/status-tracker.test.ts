import assert from "node:assert/strict";
import test from "node:test";
import {
  ownerIdentity,
  serviceWorld,
  type ServiceWorld,
} from "../../test/support/service-harness.ts";
import { FakeSessions, launchAgent, settle } from "../../test/support/status-world.ts";
import { countReads, request, result, settingsWith } from "../../test/support/store-fixtures.ts";
import { agentLabels } from "./shared/hc-labels.ts";
import { StatusTrackerService } from "./status-tracker.ts";
import { bothPaths, driveOf, drivenWorld, journalOf } from "../../test/support/journal-drive.ts";

// `it` runs a test once per discovery path, scan and journal (test/support/journal-drive.ts, #320);
// `test` runs it on the scan path only.
const it = bothPaths;

type Patch = Parameters<typeof settingsWith>[0];

function setup(
  t: test.TestContext,
  patch?: Patch,
  worldOptions: Parameters<typeof serviceWorld>[0] = {},
) {
  const w = drivenWorld(t, { settings: settingsWith(patch), ...worldOptions, selfPoll: true });
  const sessions = new FakeSessions();
  const tracker = new StatusTrackerService({
    ...w.deps,
    ...journalOf(w),
    ...journalOf(w),
    hc: w.hc,
    store: w.store,
    sessions,
    notifier: w.notifier,
  });
  t.after(() => tracker.stop());
  return { w, sessions, tracker };
}

async function started(tracker: StatusTrackerService): Promise<void> {
  await tracker.start();
  await settle();
}

/**
 * Takes over discovery before the tracker starts: nothing reaches it but what the test announces.
 * `announce` is one change to a mailbox: on the scan path the store watch's event, which names
 * nothing; on the journal path a follower batch naming the mailbox. `announceAll` is what reads
 * every mailbox: the store watch's event, or a reconcile scan.
 */
function manualDiscovery(t: test.TestContext, w: ServiceWorld) {
  const drive = driveOf(w);
  let notifyChange: (() => void) | undefined;
  if (drive) drive.follower.muted = true;
  else
    t.mock.method(w.store, "watchAll", (onChange: () => void) => {
      notifyChange = onChange;
      return () => {
        notifyChange = undefined;
      };
    });
  return {
    announce(mailbox: string): void {
      if (drive) drive.follower.deliver([mailbox]);
      else notifyChange!();
    },
    announceAll(): void {
      if (drive) drive.reconcile.request("interval");
      else notifyChange!();
    },
    /** Whether the tracker is listening (the store watch is open, or the follower subscribed). */
    get listening(): boolean {
      return drive ? drive.follower.subscribed > 0 : notifyChange !== undefined;
    },
  };
}

const kinds = (w: ServiceWorld, mailbox: string) =>
  w.store.list(mailbox, ["result"]).map((r) => r.record);

it("status: merges mailbox and hc into AgentStatus and a widget row with P5 fields", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w, {
    state: { model: "m-1", thinking: "high", contextPercent: 42, piSessionFile: "/s/a.jsonl" },
  });
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  const status = tracker.status("worker");
  assert.equal(status?.liveness, "live");
  assert.equal(status?.activity, "working");
  assert.equal(status?.terminalId, a.term!.address);
  assert.equal(status?.activeRequestId, a.requestId);
  assert.equal(status?.task, "do the thing for worker");
  const [row] = tracker.snapshot().agents;
  assert.equal(row?.state, "working");
  assert.equal(row?.model, "m-1");
  assert.equal(row?.thinking, "high");
  assert.equal(row?.contextPercent, 42);
  assert.equal(row?.sessionId, "child-worker");
  assert.equal(tracker.snapshot().unavailable, false);
  assert.deepEqual(
    tracker.all().map((s) => s.label),
    ["worker"],
  );
});

it("status: hc status and turn events update the view and notify listeners", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  await started(tracker);
  let changes = 0;
  const off = tracker.onChange(() => (changes += 1));
  w.hc.setStatus(a.term!.address, { state: "blocked", kind: "permission" });
  assert.equal(tracker.status("worker")?.activity, "blocked");
  assert.equal(tracker.status("worker")?.blockedKind, "permission");
  assert.equal(tracker.snapshot().agents[0]?.state, "blocked");
  const afterStatus = changes;
  assert.ok(afterStatus > 0);
  off();
  w.hc.setStatus(a.term!.address, { state: "working" });
  assert.equal(changes, afterStatus, "an unsubscribed listener hears nothing");
});

it("status: a throwing listener does not stop the others (negative control for isolation)", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  await started(tracker);
  let heard = 0;
  tracker.onChange(() => {
    throw new Error("listener bug");
  });
  tracker.onChange(() => (heard += 1));
  w.hc.setStatus(a.term!.address, { state: "working" });
  assert.ok(heard > 0);
  assert.ok(w.logger.at("warn").some((l) => /listener threw/.test(l.message)));
});

it("status (FM-25): a child that never reports OSC 7501 stays running; no completion is derived", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  await started(tracker);
  assert.equal(tracker.status("worker")?.activity, "unknown");
  assert.equal(tracker.status("worker")?.lifecycle, "running");
  assert.equal(tracker.snapshot().agents[0]?.state, "unknown");
  w.clock.advance(w.settings.health.inactivityMs);
  await settle();
  assert.deepEqual(kinds(w, a.mailbox), []);
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "running");
  assert.equal(w.notifier.delivered.length, 0);
});

it("status (FM-26): hc idle before the request is acknowledged is not completion", async (t) => {
  const { w, tracker } = setup(t);
  const starting = await launchAgent(w, {
    label: "boot",
    lifecycle: "starting",
    childAccepted: false,
  });
  const accepted = await launchAgent(w, { label: "acc", lifecycle: "accepted" });
  w.hc.setStatus(starting.term!.address, { state: "idle" });
  w.hc.setStatus(accepted.term!.address, { state: "idle" });
  await started(tracker);
  const rows = Object.fromEntries(tracker.snapshot().agents.map((r) => [r.label, r.state]));
  assert.equal(rows.boot, "starting");
  assert.equal(rows.acc, "unknown", "idle with an unanswered request is not 'settling'");
  assert.equal(tracker.status("boot")?.lifecycle, "starting");
  assert.deepEqual(kinds(w, starting.mailbox), []);
});

it("status: hc unreachable gives snapshot.unavailable and unknown liveness, then recovers", async (t) => {
  const { w, tracker } = setup(t);
  await launchAgent(w);
  w.hc.failAlways("server.status", {
    kind: "connect",
    message: "no socket; run hc server start",
  });
  w.hc.failAlways("terminal.list", { kind: "connect" });
  await tracker.start();
  await settle();
  assert.equal(tracker.snapshot().unavailable, true);
  assert.equal(tracker.snapshot().stale, true);
  assert.equal(tracker.status("worker")?.liveness, "unknown");
  assert.equal(tracker.snapshot().agents[0]?.state, "unknown");
  w.hc.clearFailures();
  await tracker.refresh();
  assert.equal(tracker.snapshot().unavailable, false);
  assert.equal(tracker.status("worker")?.liveness, "live");
});

it("status: a dropped event connection marks unavailable until the reconnect snapshot", async (t) => {
  const { w, tracker } = setup(t);
  await launchAgent(w);
  await started(tracker);
  w.hc.disconnect();
  assert.equal(tracker.snapshot().unavailable, true);
  assert.equal(tracker.status("worker")?.liveness, "unknown");
  w.hc.reconnect();
  await settle();
  assert.equal(tracker.snapshot().unavailable, false);
  assert.equal(tracker.status("worker")?.liveness, "live");
});

it("status: `missed` triggers a fresh terminal.list with all: true", async (t) => {
  const { w, tracker } = setup(t);
  await launchAgent(w);
  await started(tracker);
  const before = w.hc.callsTo("terminal.list").length;
  w.hc.injectMissed();
  await settle();
  const lists = w.hc.callsTo("terminal.list");
  assert.ok(lists.length > before);
  assert.equal(lists.at(-1)?.params.all, true);
  assert.deepEqual(lists.at(-1)?.params.labels, { "pelegate.scope": w.identity.scopeId });
});

it("status (#42): an agent missing from a partial snapshot is unknown, not removed, until the relist lands", async (t) => {
  const { w, tracker } = setup(t);
  await launchAgent(w);
  const subscribe = w.hc.subscribe.bind(w.hc);
  w.hc.subscribe = (filter, onItem) =>
    subscribe(filter, (item) =>
      onItem(
        item.kind === "snapshot" && item.reason === "missed" ? { ...item, terminals: [] } : item,
      ),
    );
  await started(tracker);
  assert.equal(tracker.status("worker")?.liveness, "live");
  w.hc.injectMissed();
  assert.equal(tracker.status("worker")?.liveness, "unknown", "the partial snapshot is not proof");
  await settle();
  assert.equal(tracker.status("worker")?.liveness, "live", "the authoritative relist restores it");
});

it("status (#46): a mailbox that stays unreadable warns once, and again after it recovers", async (t) => {
  const { w, tracker } = setup(t);
  await launchAgent(w);
  await started(tracker);
  const list = w.store.list.bind(w.store);
  const recordNames = w.store.recordNames.bind(w.store);
  const warnings = () =>
    w.logger.at("warn").filter((l) => /could not read an agent's mailbox/.test(l.message)).length;
  // An unreadable mailbox fails its listing; an unchanged readable one is served from the cache (#210).
  const breakList = (message: string) => {
    w.store.list = w.store.recordNames = () => {
      throw new Error(message);
    };
  };
  breakList("disk gone");
  for (let i = 0; i < 3; i += 1) await tracker.refresh();
  assert.equal(warnings(), 1, "the same cause logs once");
  breakList("bad permissions");
  await tracker.refresh();
  assert.equal(warnings(), 2, "a different cause logs again");
  w.store.list = list;
  w.store.recordNames = recordNames;
  await tracker.refresh();
  breakList("disk gone");
  await tracker.refresh();
  assert.equal(warnings(), 3, "a recovered mailbox that fails again logs again");
});

it("status (R5): finished with an active request and no result appends one synthetic exited result", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w, { state: { piSessionFile: "/s/a.jsonl" } });
  w.hc.setReadText(a.term!.address, "last words on screen");
  await started(tracker);
  w.hc.exit(a.term!.address, { exit_code: 3 });
  await settle();
  const results = kinds(w, a.mailbox);
  assert.equal(results.length, 1);
  const [result] = results;
  assert.equal(result?.outcome, "exited");
  assert.equal(result?.requestId, a.requestId);
  assert.equal(result?.runId, a.runId);
  assert.match(result?.text ?? "", /exit code 3/);
  assert.match(result?.text ?? "", /last words on screen/);
  assert.match(result?.text ?? "", /resume_agent/);
  assert.equal(result?.error?.code, "execution_error");
  const state = w.store.readState(a.mailbox);
  assert.equal(state?.lifecycle, "exited");
  assert.equal(state?.activeRequestId, undefined);
  assert.equal(state?.completedRequestId, a.requestId);
  assert.equal(tracker.status("worker")?.lifecycle, "exited");
  // The synthetic result still waits for delivery, so the row says "settling" until it is read.
  assert.equal(tracker.snapshot().agents[0]?.state, "settling");
  await w.store.markProcessed(a.mailbox, "owner", result!.id);
  await tracker.refresh();
  // Once the owner has read it, the exit is finished business: the row is hidden by default.
  // Shown, a crash reads lost, not done (only a stop's exit is done).
  assert.deepEqual(tracker.snapshot().agents, []);
  assert.equal(tracker.snapshot().hiddenFinished, 1);
  w.settings.ui.showFinishedAgents = true;
  assert.equal(tracker.snapshot().agents[0]?.state, "lost");
});

it("status (#141): noteMailboxChange settles a row on a processed mark that no watch reported", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  // Discovery never reports anything: only the direct call and the periodic scan can.
  manualDiscovery(t, w);
  await started(tracker);
  w.hc.exit(a.term!.address, { exit_code: 3 });
  await settle();
  const [result] = kinds(w, a.mailbox);
  assert.equal(tracker.snapshot().agents[0]?.state, "settling");
  await w.store.markProcessed(a.mailbox, "owner", result!.id);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(
    tracker.snapshot().agents[0]?.state,
    "settling",
    "negative control: with no notification the view stays behind",
  );
  tracker.noteMailboxChange();
  tracker.noteMailboxChange();
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.deepEqual(tracker.snapshot().agents, [], "the mark settled the row");
  assert.equal(tracker.snapshot().hiddenFinished, 1);
});

it("status (#210): a reload re-reads only the records an unfinished agent gained", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  await started(tracker);
  const recordReads = (reads: string[]) =>
    reads.filter((f) => /\/\d+-[a-z-]+-[0-9a-f-]+\.json$/.test(f)).length;
  const counter = countReads(t, ".json");
  t.after(() => counter.stop());
  tracker.noteMailboxChange();
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(recordReads(counter.reads), 0, "an unchanged mailbox is not parsed again");
  await w.store.append(a.mailbox, "steer", {
    ...request(2),
    kind: "steer",
    requestId: a.requestId!,
    text: "look at this too",
  });
  tracker.noteMailboxChange();
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(recordReads(counter.reads), 1, "only the new steer is parsed");
  assert.equal(tracker.status("worker")?.task, "do the thing for worker");
});

it("status (R5): duplicate finished events and a restarted tracker append the result once", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  await started(tracker);
  w.hc.exit(a.term!.address);
  w.hc.emit({ type: "finished", terminal: a.term!.address, data: { reason: "exited" } });
  await settle();
  assert.equal(kinds(w, a.mailbox).length, 1);
  // /reload: stop, then a fresh instance starts over the same stores.
  await tracker.stop();
  const again = new StatusTrackerService({
    ...w.deps,
    ...journalOf(w),
    hc: w.hc,
    store: w.store,
    sessions: new FakeSessions(),
    notifier: w.notifier,
  });
  t.after(() => again.stop());
  await started(again);
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  assert.equal(kinds(w, a.mailbox).length, 1, "still exactly one synthetic result");
  assert.equal(again.status("worker")?.lifecycle, "exited");
});

it("status (R5): a result the child already wrote suppresses the synthetic one", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  const now = w.clock.now();
  await w.store.append(a.mailbox, "result", {
    version: 1,
    id: w.ids.uuid(),
    runId: a.runId,
    ownerSessionId: w.identity.sessionId,
    scopeId: w.identity.scopeId,
    label: "worker",
    createdAt: now,
    kind: "result",
    requestId: a.requestId!,
    piSessionId: "child-worker",
    outcome: "completed",
    text: "done",
    completedAt: now,
  });
  await started(tracker);
  w.hc.exit(a.term!.address);
  await settle();
  const results = kinds(w, a.mailbox);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.outcome, "completed");
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "exited");
});

it("status (R5): hc removed after a kill settles through the same path", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  await started(tracker);
  await w.hc.kill(a.term!.address);
  await w.hc.rm(a.term!.address);
  await settle();
  assert.equal(kinds(w, a.mailbox).length, 1);
  assert.equal(tracker.status("worker")?.liveness, "removed");
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "exited");
});

it("status (FM-18): a finished event of a superseded run does not touch the new run", async (t) => {
  const { w, tracker } = setup(t);
  const old = await launchAgent(w);
  await started(tracker);
  // The label is reused: a new run takes over the mailbox while the old terminal lingers.
  const fresh = await launchAgent(w);
  w.store.writeState(old.mailbox, { ...fresh.state });
  await tracker.refresh();
  w.hc.exit(old.term!.address);
  await settle();
  assert.equal(w.store.readState(old.mailbox)?.runId, fresh.runId);
  assert.equal(w.store.readState(old.mailbox)?.lifecycle, "running");
  assert.deepEqual(
    kinds(w, old.mailbox).filter((r) => r.runId === old.runId),
    [],
  );
});

it("status: a launch inside the startup window is left to its launcher; later it is settled", async (t) => {
  const { w, tracker } = setup(t, { health: { staleScanMs: 1000 } });
  const a = await launchAgent(w, {
    lifecycle: "starting",
    childAccepted: false,
    recordTerminal: false,
  });
  await started(tracker);
  w.hc.exit(a.term!.address, { exit_code: 1 });
  await settle();
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "starting", "launch still owns this");
  assert.deepEqual(kinds(w, a.mailbox), []);
  // The startup wait is over but the launcher's rollback (stop, verify, poll) is still running.
  await w.clock.advanceAsync(w.settings.launch.startupTimeoutMs);
  await settle();
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "starting", "rollback window");
  assert.deepEqual(kinds(w, a.mailbox), []);
  const { stopGraceMs, stopVerifyTimeoutMs } = w.settings.delegation;
  await w.clock.advanceAsync(stopGraceMs + stopVerifyTimeoutMs + w.settings.launch.statusPollMs);
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  await settle();
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "exited");
  assert.equal(kinds(w, a.mailbox).length, 1);
});

it("status: a stopped agent (exited, request still active) is told to the owner once and its request closed", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  // What delegation's stop leaves behind: exited, the active request not cleared.
  w.store.writeState(a.mailbox, { ...w.store.readState(a.mailbox)!, lifecycle: "exited" });
  w.hc.exit(a.term!.address, { exit_code: 1 });
  await started(tracker);
  await tracker.refresh();
  await settle();
  assert.equal(kinds(w, a.mailbox).length, 1, "one synthetic result");
  const state = w.store.readState(a.mailbox)!;
  assert.equal(state.activeRequestId, undefined);
  assert.equal(state.completedRequestId, a.requestId);
  await tracker.refresh();
  await settle();
  assert.equal(kinds(w, a.mailbox).length, 1, "not revisited");
});

it("status: an exited agent that already has its result still names the request; a scan closes it", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  await w.store.append(a.mailbox, "result", {
    version: 1,
    kind: "result",
    id: w.ids.uuid(),
    runId: a.runId,
    ownerSessionId: w.identity.sessionId,
    scopeId: w.identity.scopeId,
    label: "worker",
    createdAt: w.clock.now(),
    requestId: a.requestId!,
    piSessionId: "p",
    outcome: "completed",
    completedAt: w.clock.now(),
  });
  w.store.writeState(a.mailbox, {
    ...w.store.readState(a.mailbox)!,
    lifecycle: "exited",
    pendingAskId: w.ids.uuid(),
  });
  w.hc.exit(a.term!.address);
  await started(tracker);
  await tracker.refresh();
  await settle();
  const state = w.store.readState(a.mailbox)!;
  assert.equal(state.activeRequestId, undefined);
  assert.equal(state.pendingAskId, undefined);
  assert.equal(state.completedRequestId, a.requestId);
  assert.equal(kinds(w, a.mailbox).length, 1, "no second result");
});

it("status (R17): another hc core makes liveness unknown, alerts once, and touches nothing", async (t) => {
  const { w, tracker } = setup(t, undefined, { coreId: "core-2" });
  const a = await launchAgent(w, { coreId: "core-1" });
  await started(tracker);
  assert.equal(tracker.status("worker")?.liveness, "unknown");
  assert.equal(w.notifier.alerts.length, 1);
  assert.equal(w.notifier.alerts[0]?.level, "error");
  assert.match(w.notifier.alerts[0]!.text, /core-1/);
  assert.match(w.notifier.alerts[0]!.text, /core-2/);
  assert.match(w.notifier.alerts[0]!.text, /Reconnect to the original core/);
  // The foreign terminal finishing must not settle the agent or kill anything.
  w.hc.exit(a.term!.address);
  await tracker.refresh();
  await settle();
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "running");
  assert.deepEqual(kinds(w, a.mailbox), []);
  assert.equal(w.hc.callsTo("terminal.kill").length, 0);
  assert.equal(w.hc.callsTo("terminal.rm").length, 0);
  assert.equal(w.notifier.alerts.length, 1, "one alert, not one per refresh");
});

it("status (R17): a failed first core check never lets a snapshot from another core settle anything", async (t) => {
  const { w, tracker } = setup(t, undefined, { coreId: "core-2" });
  const a = await launchAgent(w, { coreId: "core-1" });
  w.hc.failAlways("server.status", { kind: "connect", message: "no socket" });
  await started(tracker);
  // The other core knows no such terminal: a settle would append a result.
  await w.hc.kill(a.term!.address);
  await w.hc.rm(a.term!.address);
  w.hc.injectMissed();
  await settle();
  w.clock.advance(w.settings.launch.startupTimeoutMs);
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  assert.deepEqual(kinds(w, a.mailbox), []);
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "running");
  // Once the core is readable and is not the launch core, still nothing is settled.
  w.hc.clearFailures();
  await tracker.refresh();
  assert.deepEqual(kinds(w, a.mailbox), []);
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "running");
});

it("status: start after stop on the same instance forgets the old core and reminders", async (t) => {
  const { w, tracker } = setup(t, { delegation: { maxTurnsPerAssignment: 1 } });
  const a = await launchAgent(w, { lifecycle: "accepted" });
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  w.hc.bumpTurn(a.term!.address);
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  await settle();
  assert.equal(w.notifier.delivered.filter((n) => n.details?.reason === "spend-turns").length, 1);
  await tracker.stop();
  // Restarted while hc cannot say which core it is: nothing may be settled on the old core id.
  w.hc.failAlways("server.status", { kind: "connect" });
  await w.hc.kill(a.term!.address);
  await w.hc.rm(a.term!.address);
  await started(tracker);
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  assert.deepEqual(kinds(w, a.mailbox), [], "the remembered core id is gone");
  assert.equal(tracker.snapshot().unavailable, true);
});

it("status (R17 negative control): a matching core id raises no alert", async (t) => {
  const { w, tracker } = setup(t, undefined, { coreId: "core-1" });
  await launchAgent(w, { coreId: "core-1" });
  await started(tracker);
  assert.equal(tracker.status("worker")?.liveness, "live");
  assert.equal(w.notifier.alerts.length, 0);
});

it("status (R13): children of another owner session are not listed", async (t) => {
  const { w, tracker } = setup(t);
  await launchAgent(w, { label: "mine" });
  await launchAgent(w, { label: "theirs", ownerSessionId: "previous-session" });
  await started(tracker);
  assert.deepEqual(
    tracker.all().map((s) => s.label),
    ["mine"],
  );
});

it("status: start is idempotent and stop is idempotent and silences everything (R1)", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  const timers = w.clock.pending; // the harness's own: the journal's poll and reconcile scheduler
  await started(tracker);
  await tracker.start();
  assert.equal(w.hc.callsTo("events.subscribe").length, 1);
  let changes = 0;
  tracker.onChange(() => (changes += 1));
  await tracker.stop();
  await tracker.stop();
  w.hc.setStatus(a.term!.address, { state: "working" });
  w.hc.exit(a.term!.address);
  await w.clock.advanceAsync(w.settings.health.staleScanMs * 2);
  await settle();
  assert.equal(changes, 0, "no callback after dispose");
  assert.equal(w.clock.pending, timers, "no timer left");
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "running", "nothing written after stop");
  assert.equal(w.logger.at("error").length, 0);
});

it("status (R1): /reload while a finished terminal is being settled loses no work and throws nothing", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  await started(tracker);
  w.hc.exit(a.term!.address);
  await tracker.stop(); // mid-operation: the settle was just scheduled
  await settle();
  const again = new StatusTrackerService({
    ...w.deps,
    ...journalOf(w),
    hc: w.hc,
    store: w.store,
    sessions: new FakeSessions(),
    notifier: w.notifier,
  });
  t.after(() => again.stop());
  await started(again);
  assert.equal(kinds(w, a.mailbox).length, 1, "the fresh instance settles it, exactly once");
  assert.equal(w.logger.at("error").length, 0);
});

// -- attention ---------------------------------------------------------------------------------

it("attention: stale agent raises one notice, repeats on schedule, and clears on progress", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  await w.clock.advanceAsync(w.settings.health.inactivityMs - w.settings.health.staleScanMs);
  assert.equal(w.notifier.delivered.length, 0, "not stale yet");
  await w.clock.advanceAsync(w.settings.health.staleScanMs * 2);
  const stale = w.notifier.delivered.filter((n) => n.details?.reason === "stale");
  assert.equal(stale.length, 1);
  assert.equal(stale[0]?.kind, "attention");
  assert.equal(stale[0]?.from, "worker");
  assert.match(stale[0]!.content, /<pelegate from="child:worker" kind="attention">/);
  assert.match(stale[0]!.content, /advisory inactivity/);
  // Same episode, repeat window not reached: no second notice.
  await w.clock.advanceAsync(
    w.settings.health.attentionFirstRepeatMs - w.settings.health.staleScanMs * 2,
  );
  assert.equal(w.notifier.delivered.length, 1);
  await w.clock.advanceAsync(w.settings.health.staleScanMs * 3);
  assert.equal(w.notifier.delivered.length, 2, "repeats after attentionFirstRepeatMs");
  // Progress ends the episode.
  w.hc.bumpTurn(a.term!.address);
  w.hc.setStatus(a.term!.address, { state: "working" });
  await w.clock.advanceAsync(w.settings.health.staleScanMs * 2);
  assert.equal(w.notifier.delivered.length, 2);
});

it("attention: a notifier that rejects notices is logged once, and once when it recovers", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  w.hc.setStatus(a.term!.address, { state: "working" });
  w.notifier.failDeliveryWith = new Error("pi rejected the message");
  await started(tracker);
  const { staleScanMs, inactivityMs } = w.settings.health;
  await w.clock.advanceAsync(inactivityMs + staleScanMs * 2);
  await w.clock.advanceAsync(staleScanMs * 5);
  const rejected = () =>
    w.logger.at("warn").filter((l) => /owner notice was rejected/.test(l.message));
  assert.equal(rejected().length, 1, "once, not once per scan");
  assert.equal(w.notifier.delivered.length, 0);
  // Negative control: a different cause is a new failure.
  w.notifier.failDeliveryWith = new Error("pi is shutting down");
  await w.clock.advanceAsync(staleScanMs * 2);
  assert.equal(rejected().length, 2);
  w.notifier.failDeliveryWith = undefined;
  await w.clock.advanceAsync(staleScanMs * 3);
  assert.equal(w.notifier.delivered.length, 1, "delivered once it recovers");
  assert.equal(
    w.logger.at("info").filter((l) => /owner notices are accepted again/.test(l.message)).length,
    1,
  );
});

it("status: a mailbox scan that fails is logged once, and once when it works again", async (t) => {
  const { w, tracker } = setup(t);
  await launchAgent(w);
  await started(tracker);
  const failing = t.mock.method(w.store, "scan", () => {
    throw new Error("EACCES: permission denied, scandir");
  });
  const { staleScanMs } = w.settings.health;
  await w.clock.advanceAsync(staleScanMs * 4);
  const warns = () => w.logger.at("warn").filter((l) => /could not scan mailboxes/.test(l.message));
  assert.equal(warns().length, 1, "once, not once per scan");
  assert.match(warns()[0]!.message, /EACCES/);
  assert.match(warns()[0]!.message, /retries on the next change or periodic scan/);
  failing.mock.restore();
  await w.clock.advanceAsync(staleScanMs * 2);
  const again = () => w.logger.at("info").filter((l) => /scan works again/.test(l.message));
  assert.equal(again().length, 1);
  await w.clock.advanceAsync(staleScanMs * 2);
  assert.equal(again().length, 1, "once");
});

it("attention: an agent with a pending await_owner question is not reported stale", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w, {
    lifecycle: "awaiting-owner",
    state: { pendingAskId: w.ids.uuid() },
  });
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  await w.clock.advanceAsync(w.settings.health.inactivityMs * 2);
  assert.equal(w.notifier.delivered.length, 0);
});

it("attention: an unacknowledged record becomes a handoff notice after handoffAttentionAfterMs", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  w.hc.setStatus(a.term!.address, { state: "working" });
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
    text: "change course",
  });
  await started(tracker);
  await w.clock.advanceAsync(
    w.settings.health.handoffAttentionAfterMs - w.settings.health.staleScanMs,
  );
  assert.equal(w.notifier.delivered.length, 0);
  await w.clock.advanceAsync(w.settings.health.staleScanMs * 2);
  const handoff = w.notifier.delivered.filter((n) => n.details?.reason === "handoff");
  assert.equal(handoff.length, 1);
  assert.match(handoff[0]!.content, /steer record/);
});

it("attention (negative control): an acknowledged record raises no handoff notice", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  const id = w.ids.uuid();
  await w.store.append(a.mailbox, "steer", {
    version: 1,
    id,
    runId: a.runId,
    ownerSessionId: w.identity.sessionId,
    scopeId: w.identity.scopeId,
    label: "worker",
    createdAt: w.clock.now(),
    kind: "steer",
    requestId: a.requestId!,
    text: "change course",
  });
  await w.store.markProcessed(a.mailbox, "child", id);
  w.hc.setStatus(a.term!.address, { state: "working" });
  w.hc.bumpTurn(a.term!.address);
  await started(tracker);
  await w.clock.advanceAsync(
    w.settings.health.handoffAttentionAfterMs + w.settings.health.staleScanMs,
  );
  assert.equal(w.notifier.delivered.filter((n) => n.details?.reason === "handoff").length, 0);
});

it("attention: an overdue interrupt recovery is reported", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w, {
    state: {
      pendingInterrupt: {
        recordId: w.ids.uuid(),
        requestId: w.ids.uuid(),
        acceptedAt: w.clock.now(),
      },
    },
  });
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  await w.clock.advanceAsync(
    w.settings.delegation.interruptRecoveryGraceMs + w.settings.health.staleScanMs,
  );
  const notices = w.notifier.delivered.filter((n) => n.details?.reason === "interrupt");
  assert.equal(notices.length, 1);
  assert.match(notices[0]!.content, /awaiting_settlement/);
});

it("attention (R10): blocked longer than blockedAttentionMs sends a bounded screen excerpt once per episode", async (t) => {
  const { w, tracker } = setup(t, { inspect: { maxBytes: 1024, lines: 10 } });
  const a = await launchAgent(w);
  const screen = `${`old line ${"x".repeat(190)}\n`.repeat(400)}Allow rm -rf? [y/N]`;
  w.hc.setReadText(a.term!.address, screen);
  w.hc.setStatus(a.term!.address, { state: "blocked", kind: "permission" });
  await started(tracker);
  await w.clock.advanceAsync(w.settings.health.blockedAttentionMs - 1000);
  assert.equal(w.notifier.delivered.length, 0, "not blocked long enough");
  await w.clock.advanceAsync(2000);
  await settle();
  const blocked = w.notifier.delivered.filter((n) => n.details?.reason === "blocked");
  assert.equal(blocked.length, 1);
  assert.match(blocked[0]!.content, /Allow rm -rf\? \[y\/N\]/);
  assert.match(blocked[0]!.content, /permission/);
  assert.match(blocked[0]!.content, /untrusted/);
  assert.ok(
    (blocked[0]!.content.match(/old line/g)?.length ?? 0) < 10,
    "tail of at most inspect.maxBytes, not all 400 lines",
  );
  assert.match(blocked[0]!.content, /screen was cut/);
  assert.equal(w.hc.callsTo("terminal.read").length, 1, "one read for the one notice");
  // Unblocking resets the episode.
  w.hc.setStatus(a.term!.address, { state: "working" });
  w.hc.bumpTurn(a.term!.address);
  await w.clock.advanceAsync(w.settings.health.attentionFirstRepeatMs * 2);
  assert.equal(w.notifier.delivered.filter((n) => n.details?.reason === "blocked").length, 1);
});

it("attention (R10 negative control): a blocked agent that asked via await_owner is not reported", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w, {
    lifecycle: "awaiting-owner",
    state: { pendingAskId: w.ids.uuid() },
  });
  w.hc.setStatus(a.term!.address, { state: "blocked", kind: "question" });
  await started(tracker);
  await w.clock.advanceAsync(w.settings.health.blockedAttentionMs * 2);
  assert.equal(w.notifier.delivered.filter((n) => n.details?.reason === "blocked").length, 0);
  assert.equal(w.hc.callsTo("terminal.read").length, 0);
});

it("attention (R10): an unreadable screen still produces the notice, saying so", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  w.hc.setStatus(a.term!.address, { state: "blocked", kind: "auth" });
  w.hc.failAlways("terminal.read", { kind: "unavailable" });
  await started(tracker);
  await w.clock.advanceAsync(w.settings.health.blockedAttentionMs + 1000);
  await settle();
  const blocked = w.notifier.delivered.filter((n) => n.details?.reason === "blocked");
  assert.equal(blocked.length, 1);
  assert.match(blocked[0]!.content, /could not be read; use inspect_agent/);
});

it("attention (FM-27): a prompt answered while its screen is being read is not announced", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  w.hc.setStatus(a.term!.address, { state: "blocked", kind: "permission" });
  await started(tracker);
  const realRead = w.hc.read.bind(w.hc);
  w.hc.read = async (...args) => {
    const out = await realRead(...args);
    w.hc.setStatus(a.term!.address, { state: "working" }); // answered meanwhile
    return out;
  };
  await w.clock.advanceAsync(w.settings.health.blockedAttentionMs + 1000);
  await settle();
  assert.equal(w.hc.callsTo("terminal.read").length, 1, "the read did happen");
  assert.equal(w.notifier.delivered.filter((n) => n.details?.reason === "blocked").length, 0);
});

it("attention: scans are single flight; a scan stuck on a slow read is not stacked", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  w.hc.setStatus(a.term!.address, { state: "blocked", kind: "permission" });
  await started(tracker);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const realRead = w.hc.read.bind(w.hc);
  let reads = 0;
  w.hc.read = async (...args) => {
    reads += 1;
    await gate;
    return realRead(...args);
  };
  await w.clock.advanceAsync(w.settings.health.blockedAttentionMs + 1000);
  await w.clock.advanceAsync(w.settings.health.staleScanMs * 3);
  assert.equal(reads, 1, "later ticks did not start more reads");
  release();
  await settle();
  assert.equal(w.notifier.delivered.filter((n) => n.details?.reason === "blocked").length, 1);
});

it("spend (R9): turn ceiling interrupts through hc, alerts, never kills, interrupts once", async (t) => {
  const { w, tracker } = setup(t, { delegation: { maxTurnsPerAssignment: 3 } });
  const a = await launchAgent(w, { lifecycle: "accepted" });
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  w.hc.bumpTurn(a.term!.address);
  w.hc.bumpTurn(a.term!.address);
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  assert.equal(w.hc.callsTo("terminal.interrupt").length, 0, "below the ceiling");
  w.hc.bumpTurn(a.term!.address);
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  await settle();
  assert.equal(w.hc.callsTo("terminal.interrupt").length, 1);
  assert.equal(w.hc.callsTo("terminal.kill").length, 0);
  const spend = w.notifier.delivered.filter((n) => n.details?.reason === "spend-turns");
  assert.equal(spend.length, 1);
  assert.match(spend[0]!.content, /has not been stopped/);
  // The reminder repeats later, but pelegate does not interrupt a second time.
  await w.clock.advanceAsync(
    w.settings.health.attentionFirstRepeatMs + w.settings.health.staleScanMs,
  );
  await settle();
  assert.equal(w.notifier.delivered.filter((n) => n.details?.reason === "spend-turns").length, 2);
  assert.equal(w.hc.callsTo("terminal.interrupt").length, 1);
});

it("spend (R9): a cached view that still shows the over-ceiling request does not interrupt once the file moved on", async (t) => {
  for (const change of ["settled", "other request", "other run"] as const) {
    const { w, tracker } = setup(t, { delegation: { maxTurnsPerAssignment: 3 } });
    const a = await launchAgent(w, { lifecycle: "accepted" });
    w.hc.setStatus(a.term!.address, { state: "working" });
    await started(tracker);
    // The scan keeps returning what it saw before the file changed (an attribute cache on NFS).
    const stale = w.store.scan(w.identity.scopeId);
    const current = w.store.readState(a.mailbox)!;
    const next = { ...current, updatedAt: w.clock.now() };
    if (change === "settled") {
      delete next.activeRequestId;
      next.lifecycle = "settled";
    } else if (change === "other request") next.activeRequestId = w.ids.uuid();
    else next.runId = w.ids.uuid();
    w.store.writeState(a.mailbox, next);
    t.mock.method(w.store, "scan", () => stale);
    for (let i = 0; i < 3; i++) w.hc.bumpTurn(a.term!.address);
    await w.clock.advanceAsync(w.settings.health.staleScanMs);
    await settle();
    assert.equal(w.hc.callsTo("terminal.interrupt").length, 0, change);
    assert.equal(
      w.notifier.delivered.filter((n) => n.details?.reason === "spend-turns").length,
      0,
      change,
    );
    t.mock.restoreAll();
  }
});

it("spend (R9): wall-clock ceiling interrupts and alerts", async (t) => {
  const { w, tracker } = setup(t, { delegation: { maxAssignmentWallClockMs: 120000 } });
  const a = await launchAgent(w);
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  await w.clock.advanceAsync(60000);
  assert.equal(w.hc.callsTo("terminal.interrupt").length, 0);
  await w.clock.advanceAsync(90000);
  await settle();
  assert.equal(w.hc.callsTo("terminal.interrupt").length, 1);
  assert.equal(
    w.notifier.delivered.filter((n) => n.details?.reason === "spend-wallClock").length,
    1,
  );
  assert.equal(w.hc.callsTo("terminal.kill").length, 0);
});

it("spend (R9 negative control): 0 disables both ceilings", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  for (let i = 0; i < 20; i++) w.hc.bumpTurn(a.term!.address);
  w.hc.setStatus(a.term!.address, { state: "working" });
  await w.clock.advanceAsync(w.settings.health.inactivityMs - 1000);
  assert.equal(w.hc.callsTo("terminal.interrupt").length, 0);
  assert.equal(w.notifier.delivered.length, 0);
});

it("spend (R9): a failed interrupt is reported in the notice and retried at the next due time", async (t) => {
  const { w, tracker } = setup(t, { delegation: { maxTurnsPerAssignment: 1 } });
  const a = await launchAgent(w, { lifecycle: "accepted" });
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  w.hc.failOnce("terminal.interrupt", { kind: "unavailable", message: "holder busy" });
  w.hc.bumpTurn(a.term!.address);
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  await settle();
  const first = w.notifier.delivered.filter((n) => n.details?.reason === "spend-turns");
  assert.equal(first.length, 1);
  assert.match(first[0]!.content, /could not \(unavailable: holder busy\)/);
  assert.equal(w.hc.callsTo("terminal.kill").length, 0);
});

it("attention: a Notifier that rejects is retried at the next scan, not dropped", async (t) => {
  const { w, tracker } = setup(t, { delegation: { maxTurnsPerAssignment: 1 } });
  const a = await launchAgent(w, { lifecycle: "accepted" });
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  w.notifier.failDeliveryWith = new Error("pi rejected the message");
  w.hc.bumpTurn(a.term!.address);
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  await settle();
  assert.equal(w.notifier.delivered.length, 0);
  w.notifier.failDeliveryWith = undefined;
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  await settle();
  assert.equal(w.notifier.delivered.filter((n) => n.details?.reason === "spend-turns").length, 1);
});

// -- holder loss (FM-22) -----------------------------------------------------------------------

it("holder loss (FM-22): a burst of finished events is one notice listing children and session files", async (t) => {
  const { w, sessions, tracker } = setup(t);
  const a = await launchAgent(w, { label: "alpha", state: { piSessionFile: "/s/alpha.jsonl" } });
  const b = await launchAgent(w, { label: "beta", state: { piSessionFile: "/s/beta.jsonl" } });
  const c = await launchAgent(w, { label: "gamma" });
  sessions.add("/s/alpha.jsonl");
  // beta's file is missing on disk; gamma never had one.
  await started(tracker);
  for (const x of [a, b, c]) w.hc.exit(x.term!.address, { reason: "holder_lost" });
  await settle();
  assert.equal(
    w.notifier.delivered.filter((n) => n.details?.reason === "holder_lost").length,
    0,
    "held until the burst window closes",
  );
  await w.clock.advanceAsync(w.settings.health.holderLossBurstMs);
  await settle();
  const lost = w.notifier.delivered.filter((n) => n.details?.reason === "holder_lost");
  assert.equal(lost.length, 1);
  const text = lost[0]!.content;
  assert.match(text, /3 agents ended together/);
  assert.match(text, /resume_agent\(\{ session: "\/s\/alpha.jsonl"/);
  assert.match(text, /beta \(scout\): no session file was found/);
  assert.match(text, /gamma \(scout\): no session file was found/);
  assert.match(text, /holder_lost/);
  // Each child still gets its own synthetic result (R5).
  for (const x of [a, b, c]) assert.equal(kinds(w, x.mailbox).length, 1);
});

it("holder loss (negative control): ordinary exits do not raise the holder-loss notice", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w, { label: "alpha" });
  const b = await launchAgent(w, { label: "beta" });
  await started(tracker);
  w.hc.exit(a.term!.address, { reason: "exited" });
  w.hc.exit(b.term!.address, { reason: "exited" });
  await w.clock.advanceAsync(w.settings.health.holderLossBurstMs * 2);
  await settle();
  assert.equal(w.notifier.delivered.filter((n) => n.details?.reason === "holder_lost").length, 0);
  assert.equal(kinds(w, a.mailbox).length, 1);
});

// -- local activity and tracing ----------------------------------------------------------------

it("localActivity follows this session's own terminal status", async (t) => {
  const w0 = drivenWorld(t, { settings: settingsWith(), selfPoll: true });
  const own = await w0.hc.run({
    argv: ["pi"],
    cwd: "/work",
    env: {},
    labels: {},
    outlive_parent: true,
    no_notify: true,
  });
  const { tracker } = (() => {
    const tracker = new StatusTrackerService({
      ...w0.deps,
      ...journalOf(w0),
      identity: ownerIdentity({ agentDir: w0.dir, terminalId: own.address }),
      hc: w0.hc,
      store: w0.store,
      sessions: new FakeSessions(),
      notifier: w0.notifier,
    });
    return { tracker };
  })();
  t.after(() => tracker.stop());
  assert.equal(tracker.localActivity(), "unknown");
  await started(tracker);
  assert.equal(tracker.localActivity(), "unknown", "no status reported yet");
  w0.hc.setStatus(own.address, { state: "working" });
  assert.equal(tracker.localActivity(), "working");
  w0.hc.setStatus(own.address, { state: "blocked", kind: "permission" });
  assert.equal(tracker.localActivity(), "blocked");
  w0.hc.setStatus(own.address, { state: "idle" });
  assert.equal(tracker.localActivity(), "idle");
});

it("status (FM-69): refresh and scans are traced; a refresh failure is an unavailable state, not a throw", async (t) => {
  const { w, tracker } = setup(t);
  await launchAgent(w);
  await started(tracker);
  await tracker.refresh();
  assert.ok(
    w.trace.events.some((e) => e.op === "refresh" && e.phase === "end" && e.outcome === "ok"),
  );
  assert.ok(w.trace.events.some((e) => e.op === "scan" && e.phase === "start"));
  w.hc.failAlways("terminal.list", { kind: "timeout", message: "hc did not answer in time" });
  await tracker.refresh();
  assert.equal(tracker.snapshot().unavailable, true);
  assert.ok(w.logger.at("warn").some((l) => /hc unreachable/.test(l.message)));
});

it("status: a removed mailbox state disappears from the view on the next store change", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  await started(tracker);
  assert.equal(tracker.all().length, 1);
  w.store.remove(a.mailbox);
  await w.clock.advanceAsync(w.settings.mailbox.watchFallbackPollMs * 2);
  await tracker.refresh();
  assert.equal(tracker.all().length, 0);
});

// -- freshness: hc event order, mailbox watches, linger timer ---------------------------------

it("status: a stale hc finished event at or below the snapshot seq does not settle a live agent", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  const last = w.hc.emit({
    type: "status",
    terminal: a.term!.address,
    data: { status: { state: "working" } },
  });
  await started(tracker);
  // Replayed after the snapshot: hc already reflected it, and the terminal is live.
  w.hc.emit({
    type: "finished",
    terminal: a.term!.address,
    seq: last.seq,
    data: { reason: "exited" },
  });
  await settle();
  assert.equal(tracker.status("worker")?.liveness, "live");
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "running");
  assert.equal(kinds(w, a.mailbox).length, 0, "no synthetic result");
  assert.ok(w.logger.at("debug").some((l) => /already reflected/.test(l.message)));
});

it("status: an hc event older than the terminal's last applied one is dropped; a newer one applies", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  const last = w.hc.emit({
    type: "status",
    terminal: a.term!.address,
    data: { status: { state: "working" } },
  });
  await started(tracker);
  const term = a.term!.address;
  w.hc.emit({
    type: "status",
    terminal: term,
    seq: last.seq + 10,
    data: { status: { state: "blocked", kind: "permission" } },
  });
  w.hc.emit({ type: "finished", terminal: term, seq: last.seq + 5, data: { reason: "exited" } });
  await settle();
  assert.equal(tracker.status("worker")?.activity, "blocked", "the newer status stands");
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "running");
  // Negative control: the same finished event with a newer seq settles the agent.
  w.hc.emit({ type: "finished", terminal: term, seq: last.seq + 11, data: { reason: "exited" } });
  await settle();
  assert.equal(w.store.readState(a.mailbox)?.lifecycle, "exited");
});

const realPause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Real ms per attempt while waiting for fs.watch; fake time moves one ms per attempt. */
const FS_ATTEMPT_MS = 10;
const FS_ATTEMPTS = 200;

/** Fake ms until `done`, making `change` each attempt and giving fs.watch real time; fails if it needs the fallback poll. */
async function untilWatched(
  w: ServiceWorld,
  done: () => boolean,
  change: () => void,
): Promise<number> {
  const start = w.clock.now();
  for (let i = 0; i < FS_ATTEMPTS && !done(); i++) {
    // Repeated: FSEvents (macOS) starts a watch on a thread of its own, so a change made within a
    // few ms of fs.watch returning can go unreported until the fallback poll.
    change();
    await realPause(FS_ATTEMPT_MS);
    await w.clock.advanceAsync(1);
  }
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.ok(done(), "the change never reached the view");
  return w.clock.now() - start;
}

// Guards the footer's latency: the store's watchAll must report a state write before its fallback
// poll, through the watch it keeps on each mailbox of the scope (a write no longer reaches the root).
test("status: a shown agent's state write reaches the view before the fallback poll", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w, { state: { contextPercent: 10 } });
  await started(tracker);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  const took = await untilWatched(
    w,
    () => tracker.snapshot().agents[0]?.contextPercent === 55,
    () =>
      w.store.writeState(a.mailbox, { ...a.state, contextPercent: 55, updatedAt: w.clock.now() }),
  );
  assert.ok(
    took < w.settings.mailbox.watchFallbackPollMs,
    `took ${took} ms, not under the ${w.settings.mailbox.watchFallbackPollMs} ms poll`,
  );
});

it("status: a burst of mailbox writes is read once, after statusReloadCoalesceMs", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w, { state: { contextPercent: 10 } });
  const discovery = manualDiscovery(t, w);
  await started(tracker);
  assert.ok(discovery.listening);
  // Two writes, both well inside one window.
  const gap = Math.floor(w.settings.ui.statusReloadCoalesceMs / 4);
  let changes = 0;
  tracker.onChange(() => (changes += 1));
  for (const contextPercent of [20, 30]) {
    w.store.writeState(a.mailbox, { ...a.state, contextPercent, updatedAt: w.clock.now() });
    discovery.announce(a.mailbox);
    await w.clock.advanceAsync(gap);
  }
  assert.equal(changes, 0, "nothing read inside the window");
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(changes, 1, "one read for the burst");
  assert.equal(tracker.snapshot().agents[0]?.contextPercent, 30);
});

it("status: a wake-up that finds no change reads the mailboxes but does not redraw", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w, { state: { contextPercent: 10 } });
  const discovery = manualDiscovery(t, w);
  await started(tracker);
  assert.ok(discovery.listening);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  let changes = 0;
  tracker.onChange(() => (changes += 1));
  discovery.announce(a.mailbox);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(changes, 0, "nothing changed, nothing drawn");
  // Negative control: the same wake-up after a write does redraw.
  w.store.writeState(a.mailbox, { ...a.state, contextPercent: 40, updatedAt: w.clock.now() });
  discovery.announce(a.mailbox);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(changes, 1);
  assert.equal(tracker.snapshot().agents[0]?.contextPercent, 40);
});

it("status: a finished agent's view is reused while its mailbox is unchanged, and read again when it changes", async (t) => {
  const { w, tracker } = setup(t);
  const done = await launchAgent(w, { label: "done", lifecycle: "settled", withRequest: false });
  const working = await launchAgent(w, { label: "busy", state: { contextPercent: 5 } });
  const discovery = manualDiscovery(t, w);
  await started(tracker);
  assert.ok(discovery.listening);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  // A read lists the mailbox: `recordNames` for an unfinished agent (its parsed records are
  // cached, #210), `list` for a finished one whose signature changed.
  const reads = (mailbox: string) =>
    [list, names].reduce(
      (n, spy) => n + spy.mock.calls.filter((c) => c.arguments[0] === mailbox).length,
      0,
    );
  const list = t.mock.method(w.store, "list");
  const names = t.mock.method(w.store, "recordNames");
  const reload = async () => {
    discovery.announceAll();
    await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  };
  // The working agent changes on every write, so it is read each time; the finished one is not.
  for (const contextPercent of [10, 20, 30]) {
    w.store.writeState(working.mailbox, {
      ...working.state,
      contextPercent,
      updatedAt: w.clock.now(),
    });
    await reload();
  }
  assert.equal(reads(working.mailbox), 3, "a changing agent is read on every reload");
  assert.equal(reads(done.mailbox), 0, "a finished, unchanged agent is not read again");
  assert.equal(tracker.status("done")?.lifecycle, "settled");
  // Negative control: a record written with no state write is still seen.
  await w.store.append(done.mailbox, "request", request(7));
  await reload();
  assert.equal(reads(done.mailbox), 1, "a changed mailbox is read again");
  // A processed mark is a change too: it can end a pending result.
  await w.store.markProcessed(done.mailbox, "child", request(7).id);
  await reload();
  assert.equal(reads(done.mailbox), 2);
});

it("status (#211): a change that names its mailbox re-reads only that mailbox", async (t) => {
  const { w, tracker } = setup(t);
  const done = await launchAgent(w, { label: "done", lifecycle: "settled", withRequest: false });
  const idle = await launchAgent(w, { label: "idle" });
  const busy = await launchAgent(w, { label: "busy", state: { contextPercent: 5 } });
  // No discovery, so only the named changes below trigger a read.
  manualDiscovery(t, w);
  await started(tracker);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  const list = t.mock.method(w.store, "list");
  const names = t.mock.method(w.store, "recordNames");
  const processed = t.mock.method(w.store, "processedIds");
  const signature = t.mock.method(w.store, "contentSignature");
  const touched = () =>
    new Set(
      [list, names, processed].flatMap((spy) =>
        spy.mock.calls.map((c) => c.arguments[0] as string),
      ),
    );
  for (const contextPercent of [10, 20]) {
    w.clock.advance(1);
    w.store.writeState(busy.mailbox, { ...busy.state, contextPercent, updatedAt: w.clock.now() });
    tracker.noteMailboxChange(busy.mailbox);
    await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
    assert.equal(
      tracker.snapshot().agents.find((row) => row.label === "busy")?.contextPercent,
      contextPercent,
    );
  }
  assert.deepEqual([...touched()], [busy.mailbox], "only the changed mailbox is read");
  assert.equal(tracker.status("idle")?.lifecycle, idle.state.lifecycle);
  assert.equal(tracker.status("done")?.lifecycle, "settled");
  // Negative control: naming an unchanged mailbox gets it read, and nothing else.
  tracker.noteMailboxChange(idle.mailbox);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.ok(touched().has(idle.mailbox), "a named mailbox is read");
  assert.ok(!touched().has(done.mailbox), "an unnamed, unchanged one still is not");
  const checked = () => signature.mock.calls.filter((c) => c.arguments[0] === done.mailbox).length;
  assert.equal(checked(), 0, "a named burst does not even check the finished agent");
  // Negative control: an anonymous change in the same burst reads everything.
  tracker.noteMailboxChange(busy.mailbox);
  tracker.noteMailboxChange();
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.ok(checked() > 0, "a burst with an anonymous change checks every mailbox");
});

it("status (#211): a record only an anonymous change or the periodic scan announces", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  const other = await launchAgent(w, { label: "other" });
  const discovery = manualDiscovery(t, w);
  await started(tracker);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  const names = t.mock.method(w.store, "recordNames");
  const reads = () => names.mock.calls.filter((c) => c.arguments[0] === a.mailbox).length;
  const steer = (n: number) =>
    w.store.append(a.mailbox, "steer", {
      ...request(n),
      kind: "steer",
      requestId: a.requestId!,
      text: "look at this too",
    });
  await steer(2);
  tracker.noteMailboxChange(other.mailbox);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(reads(), 0, "a change that names another mailbox does not look for it");
  await w.clock.advanceAsync(w.settings.health.staleScanMs);
  assert.ok(reads() > 0, "the periodic full reload reads every mailbox again");
  const before = reads();
  await steer(3);
  discovery.announceAll();
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.ok(reads() > before, "an anonymous watch event reads it at once");
});

it("status (#211): a view waiting on a processed mark is re-read by a burst that names another mailbox", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  const other = await launchAgent(w, { label: "other" });
  manualDiscovery(t, w);
  await started(tracker);
  w.hc.exit(a.term!.address, { exit_code: 3 });
  await settle();
  const [result] = kinds(w, a.mailbox);
  const row = () => tracker.snapshot().agents.find((r) => r.label === a.label);
  assert.equal(row()?.state, "settling", "the synthetic result waits for the owner's mark");
  // The mark leaves the state alone and nothing names the mailbox: only its pending result says
  // that its view can change, so a read that names another mailbox must still read it.
  await w.store.markProcessed(a.mailbox, "owner", result!.id);
  tracker.noteMailboxChange(other.mailbox);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(row(), undefined, "the mark settled the row");
});

it("status (#211): a view waiting on the child's acknowledgement is re-read by a burst that names another mailbox", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  const other = await launchAgent(w, { label: "other" });
  manualDiscovery(t, w);
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  const row = () => tracker.snapshot().agents.find((r) => r.label === a.label)?.state;
  assert.equal(row(), "working");
  const { id } = request(9);
  await w.store.append(a.mailbox, "steer", {
    ...request(9),
    runId: a.runId,
    kind: "steer",
    requestId: a.requestId!,
    text: "change course",
  });
  tracker.noteMailboxChange(a.mailbox);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(row(), "settling", "the steer waits for the child");
  // The child's mark leaves its state alone and nothing names the mailbox.
  await w.store.markProcessed(a.mailbox, "child", id);
  tracker.noteMailboxChange(other.mailbox);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(row(), "working", "the acknowledgement shows");
});

it("status (#211): a result and a settling state written unnamed are read by a burst that names another mailbox", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  const other = await launchAgent(w, { label: "other" });
  manualDiscovery(t, w);
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  const row = () => tracker.snapshot().agents.find((r) => r.label === a.label)?.state;
  assert.equal(row(), "working");
  // The child finishes: its result and its state write reach no name (a lost notice).
  await w.store.append(a.mailbox, "result", { ...result(9, a.requestId!), runId: a.runId });
  const { activeRequestId: _active, ...rest } = a.state as typeof a.state & {
    activeRequestId?: string;
  };
  w.clock.advance(1);
  w.store.writeState(a.mailbox, {
    ...rest,
    lifecycle: "settled",
    completedRequestId: a.requestId!,
    updatedAt: w.clock.now(),
  } as typeof a.state);
  tracker.noteMailboxChange(other.mailbox);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(row(), "settling", "the undelivered result keeps the row on show");
});

it("status (#211): a new assignment written unnamed under the same lifecycle is read by its state write", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  const other = await launchAgent(w, { label: "other" });
  manualDiscovery(t, w);
  await started(tracker);
  const task = () => tracker.snapshot().agents.find((r) => r.label === a.label)?.task;
  assert.equal(task(), "do the thing for worker");
  // A new request and the state that makes it active, lifecycle still running, and no name: only
  // the state's updatedAt says the view is out of date.
  const next = { ...request(9, "the second job"), runId: a.runId };
  await w.store.append(a.mailbox, "request", next);
  await w.store.markProcessed(a.mailbox, "child", next.id);
  w.clock.advance(1);
  w.store.writeState(a.mailbox, {
    ...a.state,
    activeRequestId: next.id,
    updatedAt: w.clock.now(),
  });
  tracker.noteMailboxChange(other.mailbox);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(task(), "the second job");
});

it("status (#211): a view kept after a failed read is not reused by a burst that names another mailbox", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w);
  const other = await launchAgent(w, { label: "other" });
  manualDiscovery(t, w);
  w.hc.setStatus(a.term!.address, { state: "working" });
  await started(tracker);
  const row = () => tracker.snapshot().agents.find((r) => r.label === a.label)?.state;
  assert.equal(row(), "working");
  await w.store.append(a.mailbox, "steer", {
    ...request(9),
    runId: a.runId,
    kind: "steer",
    requestId: a.requestId!,
    text: "change course",
  });
  // The named read of the steer fails: the row keeps its earlier view.
  const names = w.store.recordNames.bind(w.store);
  const failing = t.mock.method(w.store, "recordNames", (mailbox: string, kinds: never) => {
    if (mailbox === a.mailbox) throw new Error("EIO: injected");
    return names(mailbox, kinds);
  });
  tracker.noteMailboxChange(a.mailbox);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(row(), "working", "the failed read keeps the earlier view");
  failing.mock.restore();
  tracker.noteMailboxChange(other.mailbox);
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(row(), "settling", "the next read retries it and finds the steer");
});

it("status: a terminal of a run with no row yet reads the launch's state at once", async (t) => {
  const { w, tracker } = setup(t);
  // Started before any mailbox exists, as on a first launch: watchAll has only its poll.
  await started(tracker);
  const label = "fresh";
  const mailbox = w.store.locate(w.identity.scopeId, label);
  w.store.claim(mailbox)();
  // Delegation's order: the state first, then the terminal.
  const runId = w.ids.uuid();
  w.store.writeState(mailbox, {
    version: 1,
    runId,
    ownerSessionId: w.identity.sessionId,
    scopeId: w.identity.scopeId,
    label,
    coreId: "fake-core",
    piSessionId: "child-fresh",
    definition: "scout",
    cwd: "/work",
    depth: 1,
    lifecycle: "starting",
    lastActivityAt: w.clock.now(),
    updatedAt: w.clock.now(),
  });
  await w.hc.run({
    argv: ["pi"],
    cwd: "/work",
    env: {},
    labels: agentLabels({
      runId,
      ownerSessionId: w.identity.sessionId,
      scopeId: w.identity.scopeId,
      label,
    }),
    outlive_parent: true,
    no_notify: true,
  });
  await settle();
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.ok(w.settings.ui.statusReloadCoalesceMs < w.settings.mailbox.watchFallbackPollMs);
  assert.equal(tracker.status(label)?.runId, runId, "no wait for the fallback poll");
});

it("status: a lingering finished row leaves the view at its linger end, with a change event", async (t) => {
  const lingerMs = 5000;
  const { w, tracker } = setup(t, { ui: { finishedRowLingerMs: lingerMs } });
  await launchAgent(w, { lifecycle: "settled", withRequest: false });
  await started(tracker);
  assert.equal(tracker.snapshot().agents.length, 1, "shown while it lingers");
  // The new mailbox watch's catch-up read.
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  let changes = 0;
  tracker.onChange(() => (changes += 1));
  await w.clock.advanceAsync(lingerMs - w.settings.ui.statusReloadCoalesceMs - 1);
  assert.equal(changes, 0, "nothing to redraw before the linger end");
  await w.clock.advanceAsync(1);
  assert.ok(changes > 0, "the view announces the row leaving");
  assert.equal(tracker.snapshot().agents.length, 0);
  assert.ok(w.settings.health.staleScanMs > lingerMs, "not the periodic scan");
});
