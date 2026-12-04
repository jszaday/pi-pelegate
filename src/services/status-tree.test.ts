// StatusTracker: the nested descendant tree and the usage totals (TODO status-usage, closed).
// Descendants are a display and usage set; only direct children are tracked for control.

import assert from "node:assert/strict";
import test from "node:test";
import type { UsageTotals } from "../ports/records.ts";
import { serviceWorld, type ServiceWorld } from "../../test/support/service-harness.ts";
import { FakeSessions, launchAgent, settle } from "../../test/support/status-world.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { StatusTrackerService } from "./status-tracker.ts";

function setup(t: test.TestContext) {
  const w = serviceWorld({ settings: settingsWith() });
  t.after(w.cleanup);
  const tracker = new StatusTrackerService({
    ...w.deps,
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
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(rows(tracker).has("late"), false);
  const before = w.clock.now();
  await launchAgent(w, { label: "late", ownerSessionId: lead.state.piSessionId });
  for (let i = 0; i < 200 && !rows(tracker).has("late"); i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    await w.clock.advanceAsync(1);
  }
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  assert.equal(rows(tracker).get("late")?.parentLabel, "lead");
  const took = w.clock.now() - before;
  assert.ok(
    took < w.settings.mailbox.watchFallbackPollMs,
    `took ${took} ms, not under the ${w.settings.mailbox.watchFallbackPollMs} ms poll`,
  );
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
