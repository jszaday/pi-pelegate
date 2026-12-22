// How many full reads of the scope each hc event costs the status tracker (#366), and that the reads
// it no longer makes leave no view older and no dead agent unsettled. Nothing polls the journal
// follower here, so every notice is lost: what a view shows came from the read under test.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentState } from "../ports/records.ts";
import { serviceWorld, type ServiceWorld } from "../../test/support/service-harness.ts";
import {
  FakeSessions,
  launchAgent,
  settle,
  trackUnhandledRejections,
} from "../../test/support/status-world.ts";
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
  const scan = t.mock.method(w.store, "scan");
  /** The full reads (each lists the scope once) since the last call. */
  const fullReads = (): number => {
    const count = scan.mock.callCount();
    scan.mock.resetCalls();
    return count;
  };
  return { w, tracker, fullReads };
}

/** Runs what hc's answers lead to, then the coalesced read, if one is pending. */
async function quiet(w: ServiceWorld): Promise<void> {
  await settle();
  await w.clock.advanceAsync(w.settings.ui.statusReloadCoalesceMs);
  await settle();
}

/** A state write no notice names. */
function write(
  w: ServiceWorld,
  agent: { mailbox: string; state: AgentState },
  patch: Partial<AgentState>,
): void {
  w.clock.advance(1);
  w.store.writeState(agent.mailbox, { ...agent.state, ...patch, updatedAt: w.clock.now() });
}

const row = (tracker: StatusTrackerService, label: string) =>
  tracker.snapshot().agents.find((r) => r.label === label);

/** Holds every `terminal.list` until `release`. */
function holdLists(w: ServiceWorld) {
  const list = w.hc.list.bind(w.hc);
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  w.hc.list = async (params, signal) => {
    await gate;
    return list(params, signal);
  };
  return { release: () => release() };
}

// Mutations tried (#366), each failing both of these: a snapshot that reads at once (`#load` in
// `#onItem`), and a full read that leaves the pending coalesced read in place.
test("status reads (#366): a start costs two full reads, its own and the relist's", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  await launchAgent(w);
  await tracker.start();
  assert.ok(row(tracker, "worker"), "the start's own read fills the view");
  await quiet(w);
  assert.equal(fullReads(), 2);
});

test("status reads (#366): an hc reconnect costs one full read, the relist's", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  await launchAgent(w);
  await tracker.start();
  await quiet(w);
  fullReads();
  w.hc.disconnect();
  w.hc.reconnect();
  await quiet(w);
  assert.equal(fullReads(), 1);
});

// Mutation tried (#366): an anonymous read (`#onStoreChange()`) in place of `#noteLaunch`'s named
// one. Fails this test and the next: one full read per launch.
test("status reads (#366): a launch's first terminal reads its own mailbox alone", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  await tracker.start();
  await quiet(w);
  fullReads();
  const own = await launchAgent(w, { label: "own" });
  await quiet(w);
  assert.equal(tracker.status("own")?.runId, own.runId, "the launch has its row");
  assert.equal(tracker.status("own")?.liveness, "live");
  assert.equal(fullReads(), 0);
  // A new run under a label whose row still shows the old one.
  const again = await launchAgent(w, { label: "own" });
  await quiet(w);
  assert.equal(tracker.status("own")?.runId, again.runId, "a relaunch replaces the row");
  assert.equal(fullReads(), 0);
});

test("status reads (#366): a new descendant's first terminal reads its own mailbox alone", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  const lead = await launchAgent(w, { label: "lead" });
  await tracker.start();
  await quiet(w);
  fullReads();
  const sub = await launchAgent(w, { label: "sub", ownerSessionId: lead.state.piSessionId });
  await quiet(w);
  assert.equal(row(tracker, "sub")?.parentLabel, "lead", "it has its nested row");
  // One level deeper, under a descendant the tracker itself learned from a terminal.
  await launchAgent(w, { label: "leaf", ownerSessionId: sub.state.piSessionId });
  await quiet(w);
  assert.equal(row(tracker, "leaf")?.parentLabel, "sub");
  assert.equal(fullReads(), 0);
});

// Mutation tried (#366): `#readNamed` without the terminals of the sessions it learns. Fails: `leaf`
// and `twig` never show, since their terminals came before anything tied them to this subtree.
test("status reads (#366): descendants launched before their owner's first read show with it", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  const lead = await launchAgent(w, { label: "lead" });
  await tracker.start();
  await quiet(w);
  fullReads();
  const sub = await launchAgent(w, { label: "sub", ownerSessionId: lead.state.piSessionId });
  await settle();
  const leaf = await launchAgent(w, { label: "leaf", ownerSessionId: sub.state.piSessionId });
  await settle();
  await launchAgent(w, { label: "twig", ownerSessionId: leaf.state.piSessionId });
  await quiet(w);
  assert.equal(row(tracker, "sub")?.parentLabel, "lead");
  assert.equal(row(tracker, "leaf")?.parentLabel, "sub");
  assert.equal(row(tracker, "twig")?.parentLabel, "leaf");
  assert.equal(fullReads(), 0);
});

// The same, with the owner's state already in the index from a reconcile scan whose view pass, which
// makes it part of the subtree, is still pending.
test("status reads (#366): a descendant launched between a reconcile scan and its view pass shows with the pass", async (t) => {
  const { w, tracker } = setup(t);
  const lead = await launchAgent(w, { label: "lead" });
  await tracker.start();
  await quiet(w);
  await w.journal.reconcile.start();
  t.after(() => w.journal.reconcile.stop());
  await quiet(w);
  const sub = await launchAgent(w, { label: "sub", ownerSessionId: lead.state.piSessionId });
  await settle();
  w.journal.reconcile.request("interval");
  w.clock.advance(0);
  await launchAgent(w, { label: "leaf", ownerSessionId: sub.state.piSessionId });
  await quiet(w);
  assert.equal(row(tracker, "leaf")?.parentLabel, "sub");
});

test("status reads (#366): a first terminal with no label falls back to a full read", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  await tracker.start();
  await quiet(w);
  fullReads();
  await launchAgent(w, { label: "own", labels: { "pelegate.label": "" } });
  await quiet(w);
  assert.ok(tracker.status("own"), "the row is there");
  assert.equal(fullReads(), 1);
});

// Mutation tried (#366): the snapshot leaving the read to the relist alone. Fails: the write shows
// only once hc answers, up to `hc.callTimeoutMs` later, or not at all when the list fails.
test("status reads (#366): a write is seen within one coalesce window of a snapshot, though the list fails or hangs", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  const agent = await launchAgent(w);
  await tracker.start();
  await quiet(w);

  w.hc.disconnect();
  write(w, agent, { contextPercent: 30 });
  w.hc.failOnce("terminal.list", { kind: "timeout" });
  fullReads();
  w.hc.reconnect();
  await quiet(w);
  assert.equal(tracker.snapshot().unavailable, true, "the list failed");
  assert.equal(row(tracker, "worker")?.contextPercent, 30, "the write shows all the same");
  assert.equal(fullReads(), 1);

  const lists = holdLists(w);
  w.hc.disconnect();
  write(w, agent, { contextPercent: 60 });
  w.hc.reconnect();
  await quiet(w);
  assert.equal(row(tracker, "worker")?.contextPercent, 60, "nor does it wait for a slow list");
  assert.equal(fullReads(), 1);
  // What was written while hc was slow is found by the read that follows the list.
  write(w, agent, { contextPercent: 90 });
  lists.release();
  await settle();
  assert.equal(row(tracker, "worker")?.contextPercent, 90);
  assert.equal(fullReads(), 1);
  assert.equal(tracker.status("worker")?.liveness, "live");
});

test("status reads (#366): with hc down at start the view fills from the start's read, and catches up when hc answers", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  const agent = await launchAgent(w);
  w.hc.failAlways("server.status", { kind: "connect" });
  const subscribe = w.hc.subscribe.bind(w.hc);
  let connect = () => {};
  w.hc.subscribe = (filter, onItem) => {
    // No snapshot until hc is up, as from the real client.
    if (filter.labels === undefined) return subscribe(filter, onItem);
    connect = () => void subscribe(filter, onItem);
    return { close() {} };
  };
  await tracker.start();
  await quiet(w);
  assert.equal(tracker.snapshot().unavailable, true);
  assert.ok(row(tracker, "worker"));
  assert.equal(fullReads(), 1, "the start's own");
  write(w, agent, { contextPercent: 30 });
  w.hc.clearFailures();
  connect();
  await quiet(w);
  assert.equal(row(tracker, "worker")?.contextPercent, 30);
  assert.equal(tracker.status("worker")?.liveness, "live");
  assert.equal(fullReads(), 1, "the relist's");
});

test("status reads (#366): a reconnect to a restarted core reads once and settles nothing", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  const agent = await launchAgent(w);
  await tracker.start();
  await quiet(w);
  fullReads();
  write(w, agent, { contextPercent: 30 });
  w.hc.restartCore("core-2");
  await quiet(w);
  assert.equal(fullReads(), 1);
  assert.equal(row(tracker, "worker")?.contextPercent, 30);
  assert.equal(tracker.status("worker")?.liveness, "unknown", "its terminal is on the old core");
  assert.equal(w.store.readState(agent.mailbox)?.lifecycle, "running", "nothing was settled");
});

test("status reads (#366): a child launched and dead while disconnected is settled by the reconnect's relist", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  await tracker.start();
  await quiet(w);
  w.hc.disconnect();
  const agent = await launchAgent(w);
  w.hc.exit(agent.term!.address, { exit_code: 1 });
  fullReads();
  w.hc.reconnect();
  // No coalesced read runs: the relist's own read must show the child before its reconcile pass.
  await settle();
  assert.equal(w.store.readState(agent.mailbox)?.lifecycle, "exited");
  assert.equal(tracker.status("worker")?.lifecycle, "exited");
  assert.equal(fullReads(), 2, "the relist's, and the one after the settle");
});

// Mutation tried (#366): `#reconcile` working on the views while the snapshot's read is pending.
// Fails: no view knows the run yet, so its death settles nothing until the list lands.
test("status reads (#366): a child that dies while the snapshot's read is pending is settled at once", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  await tracker.start();
  await quiet(w);
  w.hc.disconnect();
  const agent = await launchAgent(w);
  holdLists(w);
  fullReads();
  w.hc.reconnect();
  await settle();
  w.hc.exit(agent.term!.address, { exit_code: 1 });
  await settle();
  assert.equal(w.store.readState(agent.mailbox)?.lifecycle, "exited");
  await quiet(w);
  assert.equal(fullReads(), 2, "the pending read, taken early, and the one after the settle");
});

// Mutation tried (#366): that read taken whether or not one is pending. Fails: one full read.
test("status reads (#366): a finished event of a settled agent, with no read pending, reads no scope", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  const agent = await launchAgent(w, { lifecycle: "settled", withRequest: false });
  await tracker.start();
  await quiet(w);
  fullReads();
  w.hc.exit(agent.term!.address);
  await quiet(w);
  assert.equal(tracker.status("worker")?.liveness, "finished", "the event applied");
  assert.equal(fullReads(), 0);
});

test("status reads (#366): stop with a snapshot's read pending and its list in flight reads nothing more", async (t) => {
  const { w, tracker, fullReads } = setup(t);
  const rejections = trackUnhandledRejections(t);
  const agent = await launchAgent(w);
  await tracker.start();
  await quiet(w);
  const lists = holdLists(w);
  w.hc.injectMissed();
  await settle();
  fullReads();
  await tracker.stop();
  assert.equal(w.clock.pending, 0, "no timer is left");
  lists.release();
  await quiet(w);
  assert.equal(fullReads(), 0);
  // A start after it begins clean: the read that was pending is not owed.
  write(w, agent, { contextPercent: 30 });
  await tracker.start();
  await quiet(w);
  assert.equal(row(tracker, "worker")?.contextPercent, 30);
  assert.equal(fullReads(), 2);
  assert.deepEqual(rejections.seen, []);
});
