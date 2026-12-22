// The owner side's discovery, end to end, in one process (#281, docs/design-mailbox-journal.md
// sections 5.6 and 7.2), over `ownerSide` in support/journal-owner-world.ts. The tests with real
// writer processes are in journal-owner-drops.test.ts and journal-owner-processes.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { journalSeriesLockPath } from "../src/store/journal-notifier.ts";
import { HOST, writeRegistry } from "./support/journal-series-fixtures.ts";
import { judged, ownerSide, processJournal, storeOf } from "./support/journal-owner-world.ts";
import { launchAgent } from "./support/status-world.ts";

// The wiring of the checklist on #281: one scheduler, the journal to both consumers, the start
// order and the stop. `opened` guards against a per-mailbox store watch on the owner side. Mutations
// tried: the scheduler not started (no start scan: `scans` fails); the scheduler not stopped in stopServices
// (the interval still scans after stop).
{
  test("owner side: both consumers are wired to the follower and one reconcile scheduler", async (t) => {
    const s = await ownerSide(t);
    assert.equal(
      s.subscribers.size,
      4,
      "the journal alerts, the status tracker, the owner watcher and the reconcile scheduler",
    );
    assert.deepEqual(s.opened, [], "an active journal: no store watch");
    assert.equal(s.scans.length, 1, "the scheduler's start scan, once, for both consumers");
    await s.tick(s.settings.journal.reconcileMs);
    assert.equal(s.scans.length, 2, "and every journal.reconcileMs");
    await s.side.stopServices();
    assert.equal(s.subscribers.size, 0, "stopServices unsubscribes every one");
    await s.tick(s.settings.journal.reconcileMs * 2);
    assert.equal(s.scans.length, 2, "and stops the scheduler");
  });
}

// The test gap of the checklist (item 10). Mutations tried: the tracker not given `journal` (the
// row waits for the reconcile scan), and the follower's poll never driven (the same).
test("owner side: a child's journal notice reaches its status row at the next follower poll", async (t) => {
  const s = await ownerSide(t);
  assert.equal(s.row()?.contextPercent, 5);
  s.child.writeState(s.agent.mailbox, {
    ...s.agent.state,
    contextPercent: 40,
    updatedAt: s.w.clock.now(),
  });
  await s.tick(); // one follower poll
  await s.tick(s.settings.ui.statusReloadCoalesceMs);
  assert.equal(s.row()?.contextPercent, 40, "the notice named the mailbox, the row re-read it");
  assert.deepEqual(s.opened, [], "with no store watch");
});

// The reconcile scan is the status tracker's full read (#365). Mutations tried: the tracker
// subscribing with `noteMailboxChange()` again (it lists the scope after each scan), and its
// periodic scan listing on every tick. Both fail the listing count.
test("control: the same state write with no notice waits for the reconcile scan, which is the tracker's full read", async (t) => {
  const s = await ownerSide(t);
  const listed = s.trackerListings.length;
  s.older.writeState(s.agent.mailbox, {
    ...s.agent.state,
    contextPercent: 40,
    updatedAt: s.w.clock.now(),
  });
  await s.tick();
  await s.tick(s.settings.ui.statusReloadCoalesceMs);
  assert.equal(s.row()?.contextPercent, 5, "no notice, no store watch: nothing yet");
  const scans = s.scans.length;
  await s.tick(s.settings.journal.reconcileMs);
  assert.equal(s.row()?.contextPercent, 40, "the reconcile scan finds it");
  assert.equal(s.scans.length, scans + 1, "one reconcile scan in the interval");
  assert.equal(s.trackerListings.length, listed, "and no listing of the tracker's own");
});

// The unannounced-writer test of the done check, end to end: an older build's write is found by
// the reconcile scan and the user is alerted once; discovery never changes. Mutations tried: the
// alerts not built or not started (no alert); the alerts not given the owner's notifier (the alert
// goes nowhere). The control is the same traffic announced by a child of this build.
test("owner side: an older-build writer is found by the reconcile scan and alerted once; nothing opens a store watch", async (t) => {
  for (const older of [false, true]) {
    const s = await ownerSide(t);
    const { reconcileMs } = s.settings.journal;
    const writer = older ? s.older : s.child;
    for (let i = 0; i < 3; i++) {
      writer.writeState(s.agent.mailbox, {
        ...s.agent.state,
        contextPercent: 10 + i,
        updatedAt: s.w.clock.now(),
      });
      await s.tick(reconcileMs);
    }
    await s.tick(judged(s.settings));
    assert.equal(s.row()?.contextPercent, 12, "every write found");
    const alerts = s.w.notifier.alerts.filter((a) => /does not announce/.test(a.text));
    assert.equal(alerts.length, older ? 1 : 0, `older: ${older}`);
    assert.equal(s.side.journalAlerts?.stats().unannounced, older ? 3 : 0);
    assert.deepEqual(s.opened, [], "no second discovery path");
  }
});

// writerDropped: this process's own dropped notices are a recovery trigger (#278), so OwnerSide must
// hand the scheduler the notifier's count. Mutation: the count not passed (no scan until the
// interval).
test("owner side: notices this process dropped trigger a reconcile scan at the next follower poll", async (t) => {
  for (const overflow of [false, true]) {
    const s = await ownerSide(t, { journal: { queueMaxNotices: 16 } });
    const before = s.scans.length;
    // One turn of the owner's own store writes, past the queue's bound when `overflow`.
    for (let i = 0; i < (overflow ? 20 : 4); i++)
      s.w.store.writeState(s.agent.mailbox, {
        ...s.agent.state,
        contextPercent: 10 + i,
        updatedAt: s.w.clock.now(),
      });
    assert.equal(s.journal.notices.stats().dropped > 0, overflow);
    await s.tick();
    await s.tick();
    assert.equal(
      s.scans.length - before,
      overflow ? 1 : 0,
      overflow ? "a recovery scan for the drops" : "control: no drop, no scan before the interval",
    );
  }
});

// The owner watcher names the mailbox it marked, and the root passes the name on, so the status
// view re-reads that agent alone (#211). Mutation: the root's onMarked calls the anonymous read.
test("owner side: a processed mark re-reads the marked agent by name", async (t) => {
  const s = await ownerSide(t);
  const named: unknown[] = [];
  const real = s.side.status.noteMailboxChange.bind(s.side.status);
  s.side.status.noteMailboxChange = (mailbox?: Parameters<typeof real>[0]) => {
    named.push(mailbox);
    real(mailbox);
  };
  const ids = s.w.identity;
  const id = randomUUID();
  await s.child.append(s.agent.mailbox, "result", {
    version: 1,
    id,
    runId: s.agent.runId,
    ownerSessionId: ids.sessionId,
    scopeId: ids.scopeId,
    label: s.agent.label,
    createdAt: s.w.clock.now(),
    kind: "result",
    requestId: s.agent.requestId!,
    piSessionId: "child-session",
    outcome: "completed",
    text: "done",
    completedAt: s.w.clock.now(),
  });
  await s.tick();
  await s.tick(s.settings.mailbox.noticeCoalesceMs);
  assert.ok(named.includes(s.agent.mailbox), JSON.stringify(named));
  // The child's notice names it too; the mark must not add an anonymous read of every agent.
  assert.ok(!named.includes(undefined), "no anonymous read");
  assert.equal(s.w.store.isProcessed(s.agent.mailbox, "owner", id), true, "the result was marked");
});

/** A result record from the agent to its owner. */
function resultOf(s: Awaited<ReturnType<typeof ownerSide>>, id = randomUUID()) {
  return {
    version: 1 as const,
    id,
    runId: s.agent.runId,
    ownerSessionId: s.w.identity.sessionId,
    scopeId: s.w.identity.scopeId,
    label: s.agent.label,
    createdAt: s.w.clock.now(),
    kind: "result" as const,
    requestId: s.agent.requestId!,
    piSessionId: "child-session",
    outcome: "completed" as const,
    text: "done",
    completedAt: s.w.clock.now(),
  };
}

// The #281 cold review: OwnerSide must give the alerts the registry. A write no notice announced,
// on a data root where a writer of this host has a fresh presence record and a series lock naming
// a process that has exited, is that dead writer's lost notice, not an older version's. Mutation:
// OwnerSide builds the alerts without `attribution` (the change alerts). The control is the same
// write with no such record: alerted.
test("owner side: a same-host writer proven dead by its series lock excuses an unannounced change", async (t) => {
  for (const dead of [true, false]) {
    const s = await ownerSide(t);
    if (dead) {
      const pid = spawnSync(process.execPath, ["-e", ""]).pid;
      assert.ok(pid, "spawned a short-lived process");
      const runId = randomUUID();
      writeRegistry(join(s.w.dir, "journal"), "killed", {
        refreshedAt: s.w.clock.now(),
        dropped: 0,
        runId,
        pid,
      });
      const lock = journalSeriesLockPath(s.journal.locksDir, HOST, "killed");
      mkdirSync(lock, { recursive: true });
      const id = randomUUID();
      writeFileSync(join(lock, `${pid}-${id}`), JSON.stringify({ pid, id, runId, hostId: HOST }));
    }
    s.older.writeState(s.agent.mailbox, {
      ...s.agent.state,
      contextPercent: 40,
      updatedAt: s.w.clock.now(),
    });
    await s.tick(s.settings.journal.reconcileMs);
    await s.tick(judged(s.settings));
    assert.equal(s.row()?.contextPercent, 40, "found by the reconcile scan either way");
    const stats = s.side.journalAlerts?.stats();
    assert.deepEqual(
      { unannounced: stats?.unannounced, unattributed: stats?.unattributed },
      dead ? { unannounced: 0, unattributed: 1 } : { unannounced: 1, unattributed: 0 },
      `dead: ${dead}`,
    );
    assert.equal(
      s.w.notifier.alerts.filter((a) => /does not announce/.test(a.text)).length,
      dead ? 0 : 1,
    );
  }
});

// The #281 cold review's end-to-end checks. A data root with no journal when the owner starts (the
// first session after an upgrade) still delivers at the follower's polls, and the journal's
// appearance alerts nothing.
test("owner side: on a data root with no journal at start, a child's result is delivered at the next polls and nothing is alerted", async (t) => {
  const s = await ownerSide(t, {}, { fresh: true });
  assert.equal(existsSync(join(s.w.dir, "journal", "format.json")), false, "no marker at start");
  const id = randomUUID();
  await s.child.append(s.agent.mailbox, "result", resultOf(s, id));
  for (let i = 0; i < 5; i++) await s.tick();
  await s.tick(s.settings.mailbox.noticeCoalesceMs);
  assert.equal(
    s.w.store.isProcessed(s.agent.mailbox, "owner", id),
    true,
    "delivered well before journal.reconcileMs",
  );
  await s.tick(s.settings.journal.reconcileMs * 3 + judged(s.settings));
  assert.deepEqual(s.w.notifier.alerts, []);
});

// No false alarm on an up-to-date tree: every kind of announced change the owner sees, from the
// owner itself, a child and a restarted child, across reconcile scans. Mutations it catches: a
// notice kind that no longer explains its change (the kind table), a removal or reset compared as
// unannounced.
test("owner side: announced traffic of every kind alerts nothing", async (t) => {
  const s = await ownerSide(t);
  const { reconcileMs } = s.settings.journal;
  const state = (n: number, label = s.agent.state.label) => ({
    ...s.agent.state,
    label,
    contextPercent: n,
    updatedAt: s.w.clock.now(),
  });
  s.w.store.writeState(s.agent.mailbox, state(7)); // the owner's own write
  await s.tick(reconcileMs);
  await s.child.append(s.agent.mailbox, "result", resultOf(s));
  s.child.writeState(s.agent.mailbox, state(8));
  await s.tick(reconcileMs);
  // A restarted child: a new series mid-session.
  const restarted = storeOf(s.w, s.settings, processJournal(t, s.w, s.settings));
  restarted.writeState(s.agent.mailbox, state(9));
  await s.tick(reconcileMs);
  // A second agent, then its removal, and a reset of the first.
  const other = s.w.store.locate(s.w.identity.scopeId, "other");
  restarted.claim(other)();
  restarted.writeState(other, state(10, "other"));
  await s.tick(reconcileMs);
  restarted.remove(other);
  await s.tick(reconcileMs);
  restarted.reset(s.agent.mailbox);
  await s.tick(reconcileMs);
  restarted.writeState(s.agent.mailbox, state(11));
  await s.tick(reconcileMs + judged(s.settings));
  await s.tick(reconcileMs);
  assert.equal(s.side.journalAlerts?.stats().unannounced, 0);
  assert.deepEqual(s.w.notifier.alerts, []);
});

/** The messages the owner's host received, by the agents each one is from. */
const sent = (s: Awaited<ReturnType<typeof ownerSide>>) =>
  s.w.notifier.delivered.map((n) =>
    n.from !== undefined ? [n.from] : (n.details!.merged as { from: string }[]).map((m) => m.from),
  );

/** One follower poll and what it causes in that turn, with no owner time after it. */
const pollNow = async (s: Awaited<ReturnType<typeof ownerSide>>) => {
  s.drain();
  s.journal.follower.poll();
  await s.w.clock.advanceAsync(0);
};

// #387, through the real wiring. Mutations tried: OwnerSide without `openSenders` (the first
// assertion fails); `openAssignments` always empty (the sibling assertions fail).
test("owner side: a lone result does not wait the notice window; one with a working sibling does", async (t) => {
  const lone = await ownerSide(t);
  await lone.child.append(lone.agent.mailbox, "result", resultOf(lone));
  await pollNow(lone);
  assert.deepEqual(sent(lone), [["worker"]], "delivered in the turn that found it");

  const s = await ownerSide(t);
  // Launched after the owner's first walk, and announced in the poll that finds the first result.
  const other = await launchAgent(s.w, { label: "other" });
  await s.child.append(s.agent.mailbox, "result", resultOf(s));
  await pollNow(s);
  assert.deepEqual(sent(s), [], "other is working");
  await s.child.append(other.mailbox, "result", {
    ...resultOf(s),
    runId: other.runId,
    label: other.label,
    requestId: other.requestId!,
  });
  await pollNow(s);
  assert.deepEqual(sent(s), [["worker", "other"]], "one message; nobody is left to wait for");
});

test("owner side: results found by one poll are one message, with no window", async (t) => {
  const s = await ownerSide(t);
  const other = await launchAgent(s.w, { label: "other" });
  await s.child.append(s.agent.mailbox, "result", resultOf(s));
  await s.child.append(other.mailbox, "result", {
    ...resultOf(s),
    runId: other.runId,
    label: other.label,
    requestId: other.requestId!,
  });
  await pollNow(s);
  assert.deepEqual(
    sent(s).map((m) => [...m].sort()),
    [["other", "worker"]],
  );
});

test("owner side: hc being down does not make a lone result wait", async (t) => {
  const s = await ownerSide(t);
  s.w.hc.serverStatus = () => Promise.reject(new Error("hc is down"));
  s.w.hc.list = () => Promise.reject(new Error("hc is down"));
  await s.side.status.refresh();
  assert.equal(s.side.status.snapshot().unavailable, true);
  await s.child.append(s.agent.mailbox, "result", resultOf(s));
  await pollNow(s);
  assert.deepEqual(sent(s), [["worker"]], "the mailboxes say who is working, not hc");
});

// #395: a new data root. Mutations tried: no recovery scan when the journal first appears (the
// first test waits the window until the interval scan); the watcher trusts its view through an
// inactive batch (the second test delivers the worker's result alone).
test("owner side: on a data root with no journal at start, a lone result does not wait the window", async (t) => {
  const s = await ownerSide(t, {}, { fresh: true });
  await s.tick();
  await s.tick();
  assert.equal(existsSync(join(s.w.dir, "journal", "format.json")), false, "still no journal");
  const before = s.scans.length;
  s.child.writeState(s.agent.mailbox, { ...s.agent.state, updatedAt: s.w.clock.now() });
  await s.tick();
  await s.tick();
  assert.equal(s.scans.length, before + 1, "one scan when the journal appears, none per poll");
  await s.child.append(s.agent.mailbox, "result", resultOf(s));
  await pollNow(s);
  assert.deepEqual(sent(s), [["worker"]], "delivered in the turn that found it");
});

test("owner side: a child missed while the journal was not there still makes a result wait", async (t) => {
  const s = await ownerSide(t, {}, { fresh: true });
  await s.tick();
  // Launched with no notice, so only a walk can find it.
  await launchAgent({ ...s.w, store: s.older }, { label: "missed" });
  // The poll that finds the journal finds the result too, before the scan it asks for has run.
  await s.child.append(s.agent.mailbox, "result", resultOf(s));
  await pollNow(s);
  assert.deepEqual(sent(s), [], "the owner cannot tell who is working");
  await s.w.clock.advanceAsync(s.settings.mailbox.noticeCoalesceMs - 1);
  assert.deepEqual(sent(s), []);
  await s.w.clock.advanceAsync(1);
  assert.deepEqual(sent(s), [["worker"]]);
  assert.deepEqual([...s.side.messaging.openAssignments()!].sort(), ["missed", "worker"]);
});
