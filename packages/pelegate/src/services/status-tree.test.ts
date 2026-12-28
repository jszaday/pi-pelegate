// StatusTracker: the nested descendant tree and the usage totals (TODO status-usage, closed).
// Descendants are a display and usage set; only direct children are tracked for control.

import assert from "node:assert/strict";
import test from "node:test";
import type { UsageTotals } from "../ports/records.ts";
import { serviceWorld, type ServiceWorld } from "../../test/support/service-harness.ts";
import { FakeSessions, launchAgent, settle, settleUntil } from "../../test/support/status-world.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { StatusTrackerService } from "./status-tracker.ts";

function setup(t: test.TestContext) {
  const w = serviceWorld({ settings: settingsWith() });
  t.after(w.cleanup);
  const tracker = new StatusTrackerService({
    ...w.deps,
    journal: w.journal,
    hc: w.hc,
    store: w.store,
    sessions: new FakeSessions(),
    notifier: w.notifier,
  });
  t.after(() => tracker.stop());
  return { w, tracker };
}

const use = (n: number): UsageTotals => ({
  input: n,
  output: 2 * n,
  cacheRead: 3 * n,
  cacheWrite: 4 * n,
  cost: n / 100,
});

/** root -> lead (ours) -> sub -> leaf, all running, each with `use(1)`, `use(10)`, `use(100)`. */
async function chain(w: ServiceWorld, extra: { leafSettled?: boolean } = {}) {
  const lead = await launchAgent(w, { label: "lead", state: { usage: use(1) } });
  const sub = await launchAgent(w, {
    label: "sub",
    ownerSessionId: lead.state.piSessionId,
    state: { depth: 2, usage: use(10) },
  });
  const leaf = await launchAgent(w, {
    label: "leaf",
    ownerSessionId: sub.state.piSessionId,
    ...(extra.leafSettled ? { lifecycle: "settled" as const, withRequest: false } : {}),
    state: { depth: 3, usage: use(100) },
  });
  return { lead, sub, leaf };
}

const rows = (tracker: StatusTrackerService) =>
  new Map(tracker.snapshot().agents.map((r) => [r.label, r]));

test("settleUntil fails by the condition's name when it never holds", async () => {
  await assert.rejects(
    settleUntil(() => false, 20),
    /waitFor: timed out after 20 ms waiting for \(\) => false/u,
  );
});

test("status tree: a depth-3 chain shows three nested rows, but only the child is tracked", async (t) => {
  const { w, tracker } = setup(t);
  await chain(w);
  await tracker.start();
  await settle();
  const shown = rows(tracker);
  assert.deepEqual([...shown.keys()].sort(), ["lead", "leaf", "sub"]);
  assert.equal(shown.get("lead")?.parentLabel, undefined);
  assert.equal(shown.get("sub")?.parentLabel, "lead");
  assert.equal(shown.get("leaf")?.parentLabel, "sub");
  // hc liveness reaches descendant rows through the scope subscription.
  assert.equal(shown.get("leaf")?.state, "unknown");
  // Control stays with each agent's own owner.
  assert.deepEqual(
    tracker.all().map((s) => s.label),
    ["lead"],
  );
  assert.equal(tracker.status("sub"), undefined);
});

test("status tree: a descendant's working status from hc shows on its row", async (t) => {
  const { w, tracker } = setup(t);
  const { leaf } = await chain(w);
  await tracker.start();
  await settle();
  w.hc.setStatus(leaf.term!.address, { state: "working" });
  await settle();
  assert.equal(rows(tracker).get("leaf")?.state, "working");
});

test("status tree: an agent of another tree in the scope is not shown", async (t) => {
  const { w, tracker } = setup(t);
  await chain(w);
  // Negative control: owned by a session that is not in our tree.
  await launchAgent(w, { label: "stranger", ownerSessionId: "someone-else" });
  await tracker.start();
  await settle();
  assert.equal(rows(tracker).has("stranger"), false);
});

test("status tree: a grandchild appears within the reload window of its state write", async (t) => {
  const { w, tracker } = setup(t);
  const lead = await launchAgent(w, { label: "lead" });
  await tracker.start();
  await settle();
  // Long enough that no reload asked for by the start is still pending: one would read the new agent
  // early and hide a slower reload of its own.
  await w.clock.advanceAsync(10 * w.settings.ui.statusReloadCoalesceMs);
  assert.equal(rows(tracker).has("late"), false);
  const before = w.clock.now();
  await launchAgent(w, { label: "late", ownerSessionId: lead.state.piSessionId });
  // No real time: the tracker hears of the launch from the fake hc and reads the state on its own
  // reload timer, so settled promises and fake ms are all it needs.
  await settle();
  for (let i = 0; i < 200 && !rows(tracker).has("late"); i++) await w.clock.advanceAsync(1);
  assert.equal(rows(tracker).get("late")?.parentLabel, "lead");
  // The footer goal: shown within one reload window plus one redraw window of the write.
  const took = w.clock.now() - before;
  const bound = w.settings.ui.statusReloadCoalesceMs + w.settings.ui.redrawCoalesceMs;
  assert.ok(took <= bound, `took ${took} ms, over the ${bound} ms reload + redraw windows`);
});

test("status tree: a finished grandchild hides; a hidden parent's shown child moves up", async (t) => {
  const { w, tracker } = setup(t);
  await chain(w, { leafSettled: true });
  await tracker.start();
  await settle();
  // The leaf settled and nothing of it is pending: its owner (sub) is done with it.
  assert.equal(rows(tracker).has("leaf"), false);
  assert.ok(rows(tracker).has("sub"));
  // Negative control: shown when finished agents are shown.
  w.settings.ui.showFinishedAgents = true;
  assert.equal(rows(tracker).get("leaf")?.parentLabel, "sub");
});

test("status tree: under a hidden lead, its live child attaches to the root level", async (t) => {
  const { w, tracker } = setup(t);
  const lead = await launchAgent(w, { label: "lead", lifecycle: "settled", withRequest: false });
  await launchAgent(w, { label: "orphaned", ownerSessionId: lead.state.piSessionId });
  await tracker.start();
  await settle();
  const shown = rows(tracker);
  assert.equal(shown.has("lead"), false, "the finished lead is hidden");
  assert.ok(shown.has("orphaned"), "its live child stays visible");
  assert.equal(shown.get("orphaned")?.parentLabel, undefined);
});

test("status tree: rows carry tree usage, the snapshot the total below this session", async (t) => {
  const { w, tracker } = setup(t);
  await chain(w, { leafSettled: true });
  await tracker.start();
  await settle();
  const lead = tracker.status("lead");
  assert.deepEqual(lead?.usage, use(1));
  // The hidden leaf still counts.
  assert.deepEqual(lead?.treeUsage, {
    input: 111,
    output: 222,
    cacheRead: 333,
    cacheWrite: 444,
    cost: 1.11,
  });
  assert.equal(rows(tracker).get("sub")?.usage?.input, 110);
  assert.equal(tracker.snapshot().usage?.input, 111);
  assert.equal(rows(tracker).get("lead")?.usage?.input, 111);
});

test("status tree: agents that publish no usage carry no usage at all", async (t) => {
  const { w, tracker } = setup(t);
  await launchAgent(w, { label: "old" });
  await tracker.start();
  await settle();
  assert.equal(tracker.status("old")?.usage, undefined);
  assert.equal(tracker.status("old")?.treeUsage, undefined);
  assert.equal(rows(tracker).get("old")?.usage, undefined);
  assert.equal(tracker.snapshot().usage, undefined);
});

test("status tree: a settled descendant whose result is not yet consumed stays visible", async (t) => {
  const { w, tracker } = setup(t);
  const lead = await launchAgent(w, { label: "lead" });
  const leaf = await launchAgent(w, {
    label: "leaf",
    ownerSessionId: lead.state.piSessionId,
    lifecycle: "settled",
  });
  const settledState = {
    ...leaf.state,
    completedRequestId: leaf.requestId!,
    updatedAt: w.clock.now(),
  };
  delete settledState.activeRequestId;
  w.store.writeState(leaf.mailbox, settledState);
  const resultId = w.ids.uuid();
  await w.store.append(leaf.mailbox, "result", {
    version: 1,
    id: resultId,
    runId: leaf.runId,
    ownerSessionId: lead.state.piSessionId,
    scopeId: w.identity.scopeId,
    label: "leaf",
    createdAt: w.clock.now(),
    kind: "result",
    requestId: leaf.requestId!,
    piSessionId: leaf.state.piSessionId,
    outcome: "completed",
    text: "done",
    completedAt: w.clock.now(),
  });
  await tracker.start();
  await settle();
  assert.equal(rows(tracker).get("leaf")?.state, "settling", "its owner has not read the result");
  // Negative control: once its owner (lead) marks the result processed, it hides, even though
  // its state did not change (the cached view must not hold it).
  await w.store.markProcessed(leaf.mailbox, "owner", resultId);
  await tracker.refresh();
  assert.equal(rows(tracker).has("leaf"), false);
});

test("status tree: hc events of terminals outside this subtree do not redraw", async (t) => {
  const { w, tracker } = setup(t);
  const { leaf } = await chain(w);
  const stranger = await launchAgent(w, { label: "stranger", ownerSessionId: "someone-else" });
  await tracker.start();
  await settle();
  let changes = 0;
  tracker.onChange(() => (changes += 1));
  w.hc.setStatus(stranger.term!.address, { state: "working" });
  await settle();
  assert.equal(changes, 0, "a peer's status is not ours to draw");
  // Negative control: a descendant's status redraws.
  w.hc.setStatus(leaf.term!.address, { state: "working" });
  await settle();
  assert.ok(changes > 0);
});

test("status tree: a reload re-lists only descendant mailboxes whose state changed", async (t) => {
  const { w, tracker } = setup(t);
  const { lead, leaf } = await chain(w);
  await tracker.start();
  await settle();
  const listed: string[] = [];
  const list = w.store.list.bind(w.store);
  w.store.list = ((mailbox: string, ...rest: unknown[]) => {
    listed.push(mailbox);
    return (list as (...a: unknown[]) => unknown)(mailbox, ...rest);
  }) as typeof w.store.list;
  w.store.writeState(lead.mailbox, {
    ...lead.state,
    contextPercent: 5,
    updatedAt: w.clock.now() + 1,
  });
  await tracker.refresh();
  assert.equal(listed.includes(leaf.mailbox), false, "the unchanged leaf is not read again");
  w.store.writeState(leaf.mailbox, {
    ...leaf.state,
    contextPercent: 9,
    updatedAt: w.clock.now() + 2,
  });
  await tracker.refresh();
  assert.ok(listed.includes(leaf.mailbox), "a changed leaf is read again");
  assert.equal(rows(tracker).get("leaf")?.contextPercent, 9);
});
