// StatusTracker: finished agents (hidden rows, "done"), close on result, waiting on children,
// the owner header's own activity and the empty owner breadcrumb.

import assert from "node:assert/strict";
import test from "node:test";
import {
  childIdentity,
  serviceWorld,
  type ServiceWorld,
} from "@jszaday/pelegate/testing/service-harness";
import { FakeSessions, launchAgent, settle } from "@jszaday/pelegate/testing/status-world";
import { settingsWith } from "@jszaday/pelegate/testing/store-fixtures";
import { summarizeTasks } from "@jszaday/pelegate/kinds/background-tasks";
import type { ResultRecord } from "@jszaday/pelegate/ports/records";
import type { Outcome, StopResult } from "@jszaday/pelegate/ports/services";
import { StatusTrackerService } from "@jszaday/pelegate/services/status-tracker";
import { PiBgTasks, type PiEventEmitter } from "../src/adapters/pi-bg-tasks.ts";

type Patch = Parameters<typeof settingsWith>[0];

interface Closer {
  calls: Array<{ label: string; runId: string }>;
  close(label: string, runId: string): Promise<Outcome<StopResult>>;
}

function closer(w: ServiceWorld): Closer {
  const calls: Closer["calls"] = [];
  return {
    calls,
    async close(label, runId) {
      calls.push({ label, runId });
      // Stand-in for Delegation.closeAfterResult: the terminal goes away.
      const term = (await w.hc.list({ all: true })).terminals.find(
        (t) => t.labels["pelegate.run"] === runId,
      );
      if (term) {
        await w.hc.kill(term.address);
        await w.hc.rm(term.address);
      }
      return { ok: true, value: { label, stopped: [label], removed: [], tasks: [], warnings: [] } };
    },
  };
}

function setup(
  t: test.TestContext,
  patch?: Patch,
  extra: { localIdle?: () => boolean | undefined; noCloser?: boolean } = {},
) {
  const w = serviceWorld({ settings: settingsWith(patch) });
  t.after(w.cleanup);
  const close = closer(w);
  const make = () => {
    const tracker = new StatusTrackerService({
      ...w.deps,
      journal: w.journal,
      hc: w.hc,
      store: w.store,
      sessions: new FakeSessions(),
      notifier: w.notifier,
      ...(extra.noCloser ? {} : { closeFinished: (l, r) => close.close(l, r) }),
      ...(extra.localIdle ? { localIdle: extra.localIdle } : {}),
    });
    t.after(() => tracker.stop());
    return tracker;
  };
  return { w, close, tracker: make(), make };
}

async function started(tracker: StatusTrackerService): Promise<void> {
  await tracker.start();
  await settle();
}

/** A child that settled with `outcome` and whose result the owner has consumed (or not). */
async function finished(
  w: ServiceWorld,
  options: { label?: string; outcome?: ResultRecord["outcome"]; consumed?: boolean } = {},
) {
  const label = options.label ?? "worker";
  const a = await launchAgent(w, { label, lifecycle: "settled" });
  const id = w.ids.uuid();
  await w.store.append(a.mailbox, "result", {
    version: 1,
    kind: "result",
    id,
    runId: a.runId,
    ownerSessionId: w.identity.sessionId,
    scopeId: w.identity.scopeId,
    label,
    createdAt: w.clock.now(),
    requestId: a.requestId!,
    piSessionId: `child-${label}`,
    outcome: options.outcome ?? "completed",
    text: "the haiku",
    completedAt: w.clock.now(),
  });
  const state = w.store.readState(a.mailbox)!;
  const next = { ...state, completedRequestId: a.requestId!, updatedAt: w.clock.now() };
  delete next.activeRequestId;
  w.store.writeState(a.mailbox, next);
  if (options.consumed !== false) await w.store.markProcessed(a.mailbox, "owner", id);
  return { ...a, resultId: id };
}

test("a finished agent is hidden and counted; showFinishedAgents shows it as done", async (t) => {
  const { w, tracker } = setup(t, { delegation: { closeOnResult: false } });
  await finished(w);
  await launchAgent(w, { label: "busy" });
  await started(tracker);
  const snap = tracker.snapshot();
  assert.deepEqual(
    snap.agents.map((a) => a.label),
    ["busy"],
  );
  assert.equal(snap.hiddenFinished, 1);
  assert.equal(tracker.status("worker")?.finishedAt, w.clock.now());
  w.settings.ui.showFinishedAgents = true;
  const shown = tracker.snapshot();
  assert.equal(shown.agents.find((a) => a.label === "worker")?.state, "done");
  assert.equal(shown.hiddenFinished, undefined);
});

test("a finished agent lingers for ui.finishedRowLingerMs, then hides", async (t) => {
  const { w, tracker } = setup(t, {
    delegation: { closeOnResult: false },
    ui: { finishedRowLingerMs: 30000 },
  });
  await finished(w);
  await started(tracker);
  assert.equal(tracker.snapshot().agents[0]?.state, "done");
  w.clock.advance(30000);
  assert.deepEqual(tracker.snapshot().agents, []);
});

test("a result not yet consumed keeps the row as settling, not hidden or closed", async (t) => {
  const { w, tracker, close } = setup(t);
  await finished(w, { consumed: false });
  await started(tracker);
  await w.clock.advanceAsync(1000);
  assert.equal(tracker.snapshot().agents[0]?.state, "settling");
  assert.deepEqual(close.calls, []);
});

test("close on result: every outcome closes once the owner consumed the result", async (t) => {
  const { w, tracker, close } = setup(t);
  const labels = ["ok", "intr", "bad", "gone"];
  const outcomes = ["completed", "interrupted", "failed", "exited"] as const;
  for (const [i, label] of labels.entries()) await finished(w, { label, outcome: outcomes[i]! });
  await started(tracker);
  await w.clock.advanceAsync(0);
  await settle();
  assert.deepEqual(close.calls.map((c) => c.label).sort(), [...labels].sort());
  // Closed terminals leave the rows done (hidden), not lost, and the state settled.
  w.settings.ui.showFinishedAgents = true;
  await tracker.refresh();
  for (const row of tracker.snapshot().agents) assert.equal(row.state, "done", row.label);
});

// A resume inside the delay goes through Delegation.resume: delegation-resume.test.ts.
test("close on result waits closeOnResultDelayMs, then closes", async (t) => {
  const { w, tracker, close } = setup(t, { delegation: { closeOnResultDelayMs: 5000 } });
  await finished(w);
  await started(tracker);
  await w.clock.advanceAsync(4000);
  assert.deepEqual(close.calls, [], "not before the delay");
  await w.clock.advanceAsync(1000);
  await settle();
  assert.equal(close.calls.length, 1);
});

test("close on result: a refused close is not tried again for the same result", async (t) => {
  const { w, tracker, close } = setup(t, { delegation: { closeOnResultDelayMs: 1000 } });
  close.close = async (label, runId) => {
    close.calls.push({ label, runId });
    return {
      ok: false,
      error: { code: "hc_unavailable", message: "not closed", action: "retry" },
    };
  };
  const a = await finished(w);
  await started(tracker);
  await w.clock.advanceAsync(10_000);
  await settle();
  assert.equal(close.calls.length, 1);
  assert.equal(w.hc.peek(a.term!.address)?.state, "live");
});

test("close on result: an unsettled child, a pending ask or a running one is never closed", async (t) => {
  const { w, tracker, close } = setup(t);
  await launchAgent(w, { label: "running" });
  await launchAgent(w, {
    label: "asking",
    lifecycle: "awaiting-owner",
    state: { pendingAskId: w.ids.uuid() },
  });
  await started(tracker);
  await w.clock.advanceAsync(60000);
  await settle();
  assert.deepEqual(close.calls, []);
});

test("close on result: closeOnResult false keeps the terminal", async (t) => {
  const { w, tracker, close } = setup(t, { delegation: { closeOnResult: false } });
  const a = await finished(w);
  await started(tracker);
  await w.clock.advanceAsync(60000);
  await settle();
  assert.deepEqual(close.calls, []);
  assert.equal(w.hc.peek(a.term!.address)?.state, "live");
});

test("close on result: after an owner restart a finished child still live is closed", async (t) => {
  const { w, tracker, close, make } = setup(t, { delegation: { closeOnResultDelayMs: 5000 } });
  await finished(w);
  await started(tracker);
  await tracker.stop(); // the owner goes away inside the delay
  await w.clock.advanceAsync(5000);
  assert.deepEqual(close.calls, []);
  const again = make();
  await started(again);
  await w.clock.advanceAsync(5000);
  await settle();
  assert.equal(close.calls.length, 1);
});

test("a child waiting on its own children shows blocked, not unknown", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w, { label: "relay" });
  w.hc.setStatus(a.term!.address, { state: "idle" });
  await launchAgent(w, { label: "poet", ownerSessionId: "child-relay" });
  await started(tracker);
  assert.equal(tracker.snapshot().agents.find((r) => r.label === "relay")?.state, "blocked");
});

test("negative control: with its child settled the same idle parent is unknown", async (t) => {
  const { w, tracker } = setup(t);
  const a = await launchAgent(w, { label: "relay" });
  w.hc.setStatus(a.term!.address, { state: "idle" });
  await launchAgent(w, { label: "poet", ownerSessionId: "child-relay", lifecycle: "settled" });
  await started(tracker);
  assert.equal(tracker.snapshot().agents.find((r) => r.label === "relay")?.state, "unknown");
});

test("the owner header falls back to pi's idleness and the breadcrumb is empty", async (t) => {
  let idle: boolean | undefined = true;
  const { tracker } = setup(t, {}, { localIdle: () => idle });
  await started(tracker);
  assert.equal(tracker.localActivity(), "idle");
  idle = false;
  let changed = 0;
  tracker.onChange(() => (changed += 1));
  tracker.localActivityChanged();
  assert.equal(changed, 1);
  assert.equal(tracker.localActivity(), "working");
  idle = undefined;
  assert.equal(tracker.localActivity(), "unknown");
  assert.deepEqual(tracker.snapshot().breadcrumb, []);
});

test("a fenced agent's tracker holds its notices and delivers them once the fence lifts", async (t) => {
  const w = serviceWorld({ settings: settingsWith() });
  t.after(w.cleanup);
  // This process is itself a child whose owner is stopping it.
  const self = w.store.locate(w.identity.scopeId, "self");
  const selfRun = w.ids.uuid();
  const own = await launchAgent(w, { label: "self", ownerSessionId: "grand-owner" });
  const fenced = { ...w.store.readState(self)!, runId: selfRun, stoppingAt: w.clock.now() };
  w.store.writeState(self, fenced);
  w.hc.exit(own.term!.address);
  w.identity = childIdentity(
    { sessionId: w.identity.sessionId, scopeId: w.identity.scopeId, agentDir: w.identity.agentDir },
    { mailbox: self, runId: selfRun, label: "self" },
  );
  w.deps.identity = w.identity;
  const a = await launchAgent(w, { label: "kid" });
  w.hc.setStatus(a.term!.address, { state: "working" });
  const tracker = new StatusTrackerService({
    ...w.deps,
    journal: w.journal,
    hc: w.hc,
    store: w.store,
    sessions: new FakeSessions(),
    notifier: w.notifier,
  });
  t.after(() => tracker.stop());
  await started(tracker);
  await w.clock.advanceAsync(w.settings.health.inactivityMs + w.settings.health.staleScanMs * 2);
  const stale = () => w.notifier.delivered.filter((n) => n.details?.reason === "stale");
  assert.equal(stale().length, 0, "held while fenced");
  const { stoppingAt: _lifted, ...unfenced } = fenced;
  w.store.writeState(self, unfenced);
  await w.clock.advanceAsync(w.settings.health.staleScanMs * 2);
  assert.equal(stale().length, 1, "held, not dropped: delivered at the next scan");
});

test("stop waits for a close in flight, which then neither refreshes nor logs an error", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  let release: (() => void) | undefined;
  const steps: string[] = [];
  const tracker = new StatusTrackerService({
    ...w.deps,
    journal: w.journal,
    hc: w.hc,
    store: w.store,
    sessions: new FakeSessions(),
    notifier: w.notifier,
    // A close that is still cleaning up (unfencing) when the owner stops.
    closeFinished: (label) =>
      new Promise((resolve) => {
        steps.push("close started");
        release = () => {
          steps.push("close cleaned up");
          resolve({
            ok: true,
            value: { label, stopped: [], removed: [], tasks: [], warnings: [] },
          });
        };
      }),
  });
  await finished(w);
  await started(tracker);
  await w.clock.advanceAsync(0);
  await settle();
  assert.deepEqual(steps, ["close started"]);
  const stopping = tracker.stop().then(() => steps.push("stopped"));
  await settle();
  assert.deepEqual(steps, ["close started"], "stop has not returned under a running close");
  release!();
  await stopping;
  assert.deepEqual(steps, ["close started", "close cleaned up", "stopped"]);
  assert.deepEqual(w.logger.at("error"), [], "no refresh against the disposed tracker");
});

// Close on result holds a child that handed back with pi-bg tasks running (#59). The child's state
// summary is produced the way the child does it: PiBgTasks over a stub bus, then summarizeTasks.
function stubBg(reply: unknown): PiEventEmitter {
  return {
    emit(channel, data) {
      if (channel === "pi-bg:query") (data as { reply?: unknown }).reply = reply;
    },
  };
}

const RUNNING = { v: 1, running: [{ id: "bg1", command: "sleep 25", state: "background" }] };

/** What the child's pulse writes: the summary pi-bg's answer yields, or none. */
function publish(
  w: ServiceWorld,
  mailbox: Parameters<typeof w.store.readState>[0],
  reply: unknown,
) {
  const state = w.store.readState(mailbox)!;
  const next = { ...state, updatedAt: w.clock.now() } as typeof state;
  delete next.backgroundTasks;
  const summary = summarizeTasks(new PiBgTasks(stubBg(reply)).running());
  if (summary) next.backgroundTasks = summary;
  w.store.writeState(mailbox, next);
}

test("close on result is held while the child's pi-bg task runs, then happens after it ends", async (t) => {
  const { w, tracker, close } = setup(t, { delegation: { closeOnResultHoldMs: 60000 } });
  const a = await finished(w);
  publish(w, a.mailbox, RUNNING);
  await started(tracker);
  await w.clock.advanceAsync(30000);
  await tracker.refresh();
  assert.deepEqual(close.calls, [], "held while the task runs");
  publish(w, a.mailbox, { v: 1, running: [] });
  await tracker.refresh();
  await w.clock.advanceAsync(0);
  await settle();
  assert.equal(close.calls.length, 1, "closed once the task ended");
});

test("close on result: the hold expires and the terminal closes", async (t) => {
  const { w, tracker, close } = setup(t, { delegation: { closeOnResultHoldMs: 60000 } });
  const a = await finished(w);
  publish(w, a.mailbox, RUNNING);
  await started(tracker);
  await w.clock.advanceAsync(59000);
  assert.deepEqual(close.calls, []);
  await w.clock.advanceAsync(1000);
  await settle();
  assert.equal(close.calls.length, 1, "closed at expiry with the task still running");
});

test("close on result: summary changes mid-hold do not restart the hold", async (t) => {
  const { w, tracker, close } = setup(t, { delegation: { closeOnResultHoldMs: 60000 } });
  const a = await finished(w);
  publish(w, a.mailbox, RUNNING);
  await started(tracker);
  await w.clock.advanceAsync(40000);
  // Another task starts: the summary (and the state's updatedAt) changes.
  publish(w, a.mailbox, {
    v: 1,
    running: [...RUNNING.running, { id: "bg2", command: "sleep 99", state: "background" }],
  });
  await tracker.refresh();
  assert.deepEqual(close.calls, [], "still held at 40 s");
  await w.clock.advanceAsync(20000);
  await settle();
  assert.equal(close.calls.length, 1, "closed at the original 60 s deadline");
});

test("close on result: a dead terminal is not held", async (t) => {
  const { w, tracker, close } = setup(t, { delegation: { closeOnResultHoldMs: 60000 } });
  const a = await finished(w);
  publish(w, a.mailbox, RUNNING);
  w.hc.exit(a.term!.address);
  await started(tracker);
  await w.clock.advanceAsync(0);
  await settle();
  assert.equal(close.calls.length, 1, "closed at once although the summary lists a task");
});

test("close on result: no pi-bg reply or an unknown contract version closes at once", async (t) => {
  const { w, tracker, close } = setup(t, { delegation: { closeOnResultHoldMs: 60000 } });
  const none = await finished(w, { label: "nobg" });
  const unknown = await finished(w, { label: "v2" });
  publish(w, none.mailbox, undefined);
  publish(w, unknown.mailbox, { ...RUNNING, v: 2 });
  await started(tracker);
  await w.clock.advanceAsync(0);
  await settle();
  assert.deepEqual(close.calls.map((c) => c.label).sort(), ["nobg", "v2"]);
});

test("close on result: closeOnResultHoldMs 0 does not hold", async (t) => {
  const { w, tracker, close } = setup(t, { delegation: { closeOnResultHoldMs: 0 } });
  const a = await finished(w);
  publish(w, a.mailbox, RUNNING);
  await started(tracker);
  await w.clock.advanceAsync(0);
  await settle();
  assert.equal(close.calls.length, 1);
});
