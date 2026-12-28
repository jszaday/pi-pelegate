import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { serviceWorld } from "../../test/support/service-harness.ts";
import { FakeSessions, launchAgent, settle } from "../../test/support/status-world.ts";
import { agentState, settingsWith } from "../../test/support/store-fixtures.ts";
import { RecoveryService } from "./recovery.ts";
import type { GcReport } from "../ports/services.ts";
import type { SweepLeaseOutcome } from "../ports/store.ts";
import { RetentionLifecycle } from "./retention.ts";

const empty = (patch: Partial<GcReport> = {}): GcReport => ({
  removedMailboxes: 0,
  removedEvidence: 0,
  reclaimedOrphans: [],
  issues: [],
  ...patch,
});

/** Advances the fake clock one sweep interval at a time, waiting for the sweep each tick starts: the store's file calls are real and asynchronous, which the clock's flush does not wait for. */
async function advance(
  w: ReturnType<typeof serviceWorld>,
  retention: RetentionLifecycle,
  ms: number,
): Promise<void> {
  const step = w.settings.mailbox.gcIntervalMs;
  let left = ms;
  do {
    const d = Math.min(step, left);
    await w.clock.advanceAsync(d);
    // The pass sleeps (clock.sleep(0)) between mailboxes, and the fake clock fires a sleep only when advanced: turn it until the pass is idle.
    let idle = false;
    const done = retention.whenIdle().then(() => (idle = true));
    while (!idle) {
      await w.clock.advanceAsync(0);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await done;
    left -= d;
  } while (left > 0);
}

function setup(t: test.TestContext, impl: (signal?: AbortSignal) => Promise<GcReport>) {
  const w = serviceWorld();
  t.after(w.cleanup);
  const calls: (AbortSignal | undefined)[] = [];
  const make = () =>
    new RetentionLifecycle({
      ...w.deps,
      notifier: w.notifier,
      recovery: {
        collectGarbage: (signal) => {
          calls.push(signal);
          return impl(signal);
        },
      },
    });
  const retention = make();
  t.after(() => retention.stop());
  return { w, calls, retention, make };
}

test("retention: sweeps once soon after start, then every gcIntervalMs", async (t) => {
  const { w, calls, retention } = setup(t, async () => empty());
  await retention.start();
  await w.clock.advanceAsync(0);
  await settle();
  assert.equal(calls.length, 1);
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs);
  assert.equal(calls.length, 2);
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs);
  assert.equal(calls.length, 3);
  assert.ok(w.trace.of("retention.sweep").some((s) => s.outcome !== undefined));
});

test("retention: start is idempotent (one timer set, not two)", async (t) => {
  const { w, calls, retention } = setup(t, async () => empty());
  await retention.start();
  await retention.start();
  await w.clock.advanceAsync(0);
  await settle();
  assert.equal(calls.length, 1);
});

test("retention: a sweep still running makes the next tick a no-op (single flight)", async (t) => {
  let release!: () => void;
  const { w, calls, retention } = setup(
    t,
    () => new Promise<GcReport>((resolve) => (release = () => resolve(empty()))),
  );
  await retention.start();
  await w.clock.advanceAsync(0);
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs * 3);
  assert.equal(calls.length, 1, "no overlapping sweeps");
  release();
  await settle();
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs);
  assert.equal(calls.length, 2);
});

test("retention: issues reach the owner as warnings; a clean sweep says nothing", async (t) => {
  let report = empty({
    issues: ["Mailbox /x is a symbolic link; delete the link by hand"],
  });
  const { w, retention } = setup(t, async () => report);
  await retention.start();
  await w.clock.advanceAsync(0);
  await settle();
  assert.deepEqual(w.notifier.alerts, [
    {
      text: "Mailbox /x is a symbolic link; delete the link by hand",
      level: "warning",
    },
  ]);
  report = empty();
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs);
  assert.equal(w.notifier.alerts.length, 1);
});

test("retention: an issue that persists is alerted once per session; a new one alerts alone; one that clears and recurs alerts again", async (t) => {
  let report = empty({ issues: ["A is broken", "B is broken"] });
  const { w, retention } = setup(t, async () => report);
  const interval = w.settings.mailbox.gcIntervalMs;
  const texts = () => w.notifier.alerts.map((a) => a.text);
  await retention.start();
  await w.clock.advanceAsync(0);
  await settle();
  await w.clock.advanceAsync(interval);
  await w.clock.advanceAsync(interval);
  assert.deepEqual(texts(), ["A is broken", "B is broken"], "each issue once across three sweeps");
  report = empty({ issues: ["B is broken", "C is broken"] });
  await w.clock.advanceAsync(interval);
  assert.deepEqual(texts(), ["A is broken", "B is broken", "C is broken"], "only the new one");
  report = empty({ issues: ["A is broken"] });
  await w.clock.advanceAsync(interval);
  assert.equal(w.notifier.alerts.length, 4, "A recurred after clearing: alerted again");
  await w.clock.advanceAsync(interval);
  assert.equal(w.notifier.alerts.length, 4, "and then quiet again");
});

test("retention: a failed sweep neither alerts nor forgets what was already reported", async (t) => {
  let fail = false;
  const { w, retention } = setup(t, async () => {
    if (fail) throw new Error("disk went away");
    return empty({ issues: ["A is broken"] });
  });
  await retention.start();
  await w.clock.advanceAsync(0);
  await settle();
  fail = true;
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs);
  fail = false;
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs);
  assert.equal(w.notifier.alerts.length, 1);
});

/** The retention lifecycle over a real recovery service whose lease is scripted. */
function leased(t: test.TestContext, outcome: SweepLeaseOutcome<unknown>) {
  const w = serviceWorld();
  t.after(w.cleanup);
  const recovery = new RecoveryService({
    ...w.deps,
    hc: w.hc,
    store: w.store,
    evidence: w.evidence,
    sessions: new FakeSessions(),
    notifier: w.notifier,
    lease: {
      runExclusiveSweep: async (_interval, sweep) =>
        outcome.ran ? { ...outcome, value: await sweep() } : outcome,
    },
  });
  const retention = new RetentionLifecycle({ ...w.deps, notifier: w.notifier, recovery });
  t.after(() => retention.stop());
  return { w, retention };
}

test("retention (#204): a skip for a stuck or unverifiable lease alerts the owner with the action, once", async (t) => {
  const { w, retention } = leased(t, {
    ran: false,
    reason:
      "the retention sweep lease cannot be verified, so this session skips its sweep; remove that directory by hand",
    problem: true,
  });
  await retention.start();
  await advance(w, retention, 0);
  await advance(w, retention, w.settings.mailbox.gcIntervalMs);
  assert.equal(w.notifier.alerts.length, 1, "alerted once across two sweeps");
  assert.match(
    w.notifier.alerts[0]!.text,
    /store-wide cleanup was skipped.*remove that directory by hand/,
  );
  assert.equal(w.notifier.alerts[0]!.level, "warning");
});

test("retention (#204 negative control): the ordinary skip, another session swept recently, alerts nobody", async (t) => {
  const { w, retention } = leased(t, {
    ran: false,
    reason: "another session swept this data root less than half an interval ago",
    problem: false,
  });
  await retention.start();
  await advance(w, retention, 0);
  assert.deepEqual(w.notifier.alerts, []);
});

test("retention (#204): a sweep that ran but could not release its lease alerts with the cause, not as skipped", async (t) => {
  const { w, retention } = leased(t, {
    ran: true,
    value: undefined,
    releaseFailure: "ownership changed",
  });
  await retention.start();
  await advance(w, retention, 0);
  assert.equal(w.notifier.alerts.length, 1);
  assert.match(
    w.notifier.alerts[0]!.text,
    /cleanup ran, but releasing its lease failed \(ownership changed\)/,
  );
  assert.doesNotMatch(w.notifier.alerts[0]!.text, /skipped/);
});

test("retention (#204): a skip after the second stamp check that could not release its lease alerts with the cause", async (t) => {
  const { w, retention } = leased(t, {
    ran: false,
    reason: "another session swept this data root less than half an interval ago",
    problem: false,
    releaseFailure: "ownership changed",
  });
  await retention.start();
  await advance(w, retention, 0);
  assert.equal(w.notifier.alerts.length, 1);
  assert.match(
    w.notifier.alerts[0]!.text,
    /skipped, but releasing the lease failed \(ownership changed\).*by hand/,
  );
});

test("retention: a broken mailbox of another scope surfaces once per session across sweeps (#146)", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const recovery = new RecoveryService({
    ...w.deps,
    hc: w.hc,
    store: w.store,
    evidence: w.evidence,
    sessions: new FakeSessions(),
    notifier: w.notifier,
  });
  const retention = new RetentionLifecycle({
    ...w.deps,
    notifier: w.notifier,
    recovery,
  });
  t.after(() => retention.stop());
  const other = w.store.locate("another-scope", "stranger");
  w.store.writeState(other, agentState({ label: "stranger", scopeId: "another-scope" }));
  writeFileSync(join(other, "state.json"), "{ not json");
  const interval = w.settings.mailbox.gcIntervalMs;
  await retention.start();
  await advance(w, retention, 0);
  await advance(w, retention, interval);
  await advance(w, retention, interval);
  // The unreadable mailbox, plus the evidence-cleanup skip it causes: two issues, once each.
  assert.equal(w.notifier.alerts.length, 2, "reported once, not once per sweep");
  assert.match(w.notifier.alerts[0]!.text, /state\.json is not valid JSON/);
  writeFileSync(
    join(other, "state.json"),
    JSON.stringify(agentState({ label: "stranger", scopeId: "another-scope" })),
  );
  await advance(w, retention, interval);
  writeFileSync(join(other, "state.json"), "{ not json");
  await advance(w, retention, interval);
  assert.equal(w.notifier.alerts.length, 4, "recurred after it had cleared: reported again");
});

test("retention: a failing sweep is logged and retried at the next interval", async (t) => {
  let fail = true;
  const { w, calls, retention } = setup(t, async () => {
    if (fail) throw new Error("disk went away");
    return empty();
  });
  await retention.start();
  await w.clock.advanceAsync(0);
  await settle();
  assert.ok(w.logger.at("warn").some((l) => /sweep failed/.test(l.message)));
  fail = false;
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs);
  assert.equal(calls.length, 2);
  assert.equal(w.logger.at("error").length, 0);
});

test("retention (R1): stop cancels the timers; a sweep in flight at stop reports nothing; a fresh instance works", async (t) => {
  let release!: () => void;
  let first = true;
  const { w, calls, retention, make } = setup(t, () => {
    if (first) {
      first = false;
      return new Promise<GcReport>(
        (resolve) => (release = () => resolve(empty({ issues: ["late"] }))),
      );
    }
    return Promise.resolve(empty());
  });
  await retention.start();
  await w.clock.advanceAsync(0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.aborted, false);
  await retention.stop();
  assert.equal(calls[0]?.aborted, true, "the in-flight sweep is told to abort");
  assert.equal(w.clock.pending, 0);
  release();
  await settle();
  assert.deepEqual(w.notifier.alerts, [], "nothing reported after stop");
  await w.clock.advanceAsync(w.settings.mailbox.gcIntervalMs * 2);
  assert.equal(calls.length, 1);
  const again = make();
  t.after(() => again.stop());
  await again.start();
  await w.clock.advanceAsync(0);
  await settle();
  assert.equal(calls.length, 2);
  await retention.stop();
  await retention.stop();
});

// -- the evidence size cap, enforced by the real recovery sweep -----------------------------------

const CAP = 4096; // evidence.totalMaxBytes minimum, so the test needs no new tunable
const BIG = "x".repeat(3000);

async function capWorld(t: test.TestContext) {
  const w = serviceWorld({
    settings: settingsWith({ evidence: { totalMaxBytes: CAP } }),
  });
  t.after(w.cleanup);
  const recovery = new RecoveryService({
    ...w.deps,
    hc: w.hc,
    store: w.store,
    evidence: w.evidence,
    sessions: new FakeSessions(),
    notifier: w.notifier,
  });
  const retention = new RetentionLifecycle({
    ...w.deps,
    notifier: w.notifier,
    recovery,
  });
  t.after(() => retention.stop());
  /** Snapshots created one clock tick apart, so "oldest" is unambiguous. */
  const put = async (name: string) => {
    const item = await w.evidence.putText(name, BIG);
    w.clock.advance(1);
    return item;
  };
  const sweep = async () => {
    await retention.start();
    await advance(w, retention, 0);
    await settle();
  };
  return { w, put, sweep, retention };
}

test("retention: over the evidence cap, a snapshot no record names yet is kept until it is older than the retention window", async (t) => {
  const { w, put, sweep, retention } = await capWorld(t);
  const [a, b, c] = [await put("a"), await put("b"), await put("c")];
  await sweep();
  for (const item of [a, b, c])
    assert.ok(await w.evidence.get(item.id), "young and unnamed: its record may be about to land");
  assert.equal(w.notifier.alerts.length, 1, "still over the cap, so it is reported");
  // Past the retention window the ordinary collection removes them, cap or no cap.
  await advance(w, retention, w.settings.mailbox.retentionMs + w.settings.mailbox.gcIntervalMs);
  assert.equal(await w.evidence.get(a.id), undefined);
});

test("retention: a sweep over the cap does not delete a snapshot whose record is written just afterwards", async (t) => {
  const { w, put, sweep } = await capWorld(t);
  const [a, b] = [await put("a"), await put("b")]; // together over the cap
  await sweep();
  const agent = await launchAgent(w);
  await attach(w, agent, a, false);
  await attach(w, agent, b, false);
  assert.ok(await w.evidence.get(a.id), "the snapshot a record then names is still there");
  assert.ok(await w.evidence.get(b.id));
});

test("retention: the over-cap alert is raised once until the total fits again", async (t) => {
  const { w, put, sweep, retention } = await capWorld(t);
  await put("a");
  await put("b");
  await sweep();
  assert.equal(w.notifier.alerts.length, 1);
  await advance(w, retention, w.settings.mailbox.gcIntervalMs);
  assert.equal(w.notifier.alerts.length, 1, "the same condition is not alerted again");
  // Age the snapshots out so the total fits, then exceed the cap again: a new condition.
  await advance(w, retention, w.settings.mailbox.retentionMs);
  assert.equal(w.notifier.alerts.length, 1);
  await put("c");
  await put("d");
  await advance(w, retention, w.settings.mailbox.gcIntervalMs);
  assert.equal(w.notifier.alerts.length, 2, "alerted again after the total had fit");
});

test("retention: under the cap nothing is removed (negative control)", async (t) => {
  const { w, put, sweep } = await capWorld(t);
  const a = await put("a");
  await sweep();
  assert.ok(await w.evidence.get(a.id));
});

test("retention: a snapshot a mailbox record references survives the cap; unreachable excess is reported with cause and action", async (t) => {
  const { w, put, sweep } = await capWorld(t);
  const kept = await put("kept");
  const other = await put("other");
  const dropped = await put("dropped");
  const a = await launchAgent(w);
  const attach = (item: typeof kept) => ({
    type: "file" as const,
    evidenceId: item.id,
    name: item.name,
    sha256: item.sha256,
    bytes: item.bytes,
  });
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
    text: "see files",
    attachments: [attach(kept), attach(other)],
  });
  await sweep();
  assert.ok(await w.evidence.get(dropped.id), "young and unnamed: kept, its record may be coming");
  assert.ok(await w.evidence.get(kept.id), "referenced snapshots are never removed");
  assert.ok(await w.evidence.get(other.id));
  assert.equal(w.notifier.alerts.length, 1, "reported once per round");
  assert.match(w.notifier.alerts[0]!.text, /evidence\.totalMaxBytes/);
  assert.match(
    w.notifier.alerts[0]!.text,
    /Stop or remove the agents|raise evidence\.totalMaxBytes/,
  );
});

// -- which snapshots the cap may take: settled and delivered ones, oldest-settled first ------------

type World = Awaited<ReturnType<typeof capWorld>>["w"];

/** Appends a steer record carrying `item` to the agent's mailbox; `processed` marks it delivered. */
async function attach(
  w: World,
  agent: { mailbox: string; runId: string; requestId?: string },
  item: { id: string; name: string; sha256: string; bytes: number },
  processed: boolean,
) {
  const stored = await w.store.append(agent.mailbox, "steer", {
    version: 1,
    id: w.ids.uuid(),
    runId: agent.runId,
    ownerSessionId: w.identity.sessionId,
    scopeId: w.identity.scopeId,
    label: "worker",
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
  if (processed) await w.store.markProcessed(agent.mailbox, "child", stored.record.id);
}

test("retention: evidence of settled mailboxes whose records were delivered is trimmed oldest-settled first", async (t) => {
  const { w, put, sweep } = await capWorld(t);
  const [s1, s2, s3] = [await put("s1"), await put("s2"), await put("s3")];
  const now = w.clock.now();
  const settle = (label: string, updatedAt: number) =>
    launchAgent(w, {
      label,
      lifecycle: "settled",
      withTerminal: false,
      state: { updatedAt, activeRequestId: undefined },
    });
  // Settle order is B (s2), A (s1), C (s3); creation order is s1, s2, s3.
  const a = await settle("a", now - 100);
  const b = await settle("b", now - 500);
  const c = await settle("c", now - 50);
  await attach(w, a, s1, true);
  await attach(w, b, s2, true);
  await attach(w, c, s3, true);
  await sweep();
  assert.equal(await w.evidence.get(s2.id), undefined, "settled earliest goes first");
  assert.equal(await w.evidence.get(s1.id), undefined);
  assert.ok(await w.evidence.get(s3.id), "settled last is kept once the total fits");
});

test("retention: evidence of an undelivered result or of a running mailbox is never trimmed", async (t) => {
  const { w, put, sweep } = await capWorld(t);
  const [undelivered, running, free] = [await put("u"), await put("r"), await put("f")];
  const now = w.clock.now();
  const settled = await launchAgent(w, {
    label: "done",
    lifecycle: "settled",
    withTerminal: false,
    state: { updatedAt: now - 10, activeRequestId: undefined },
  });
  const busy = await launchAgent(w, { label: "busy" });
  // A settled mailbox whose record the recipient has not processed yet, and a running one whose
  // record was processed: both protect their evidence.
  await attach(w, settled, undelivered, false);
  await attach(w, busy, running, true);
  await attach(w, settled, free, true);
  await sweep();
  assert.ok(await w.evidence.get(undelivered.id), "undelivered record: kept");
  assert.ok(await w.evidence.get(running.id), "running mailbox: kept");
  assert.equal(
    await w.evidence.get(free.id),
    undefined,
    "negative control: delivered and settled goes",
  );
  assert.equal(w.notifier.alerts.length, 1, "still over the cap, reported once");
});

test("retention: the journal's dead-series removal runs after each collection, and its issues alert once like the others (#256)", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  let sweeps = 0;
  const retention = new RetentionLifecycle({
    ...w.deps,
    notifier: w.notifier,
    recovery: { collectGarbage: async () => empty({ issues: ["mailbox issue"] }) },
    journal: {
      sweep: async () => {
        sweeps += 1;
        if (sweeps === 3) throw new Error("EIO");
        return {
          removedSeries: 1,
          removedRecords: 0,
          removedLocks: 0,
          removedTemporaries: 0,
          removedDirectories: 0,
          keptLive: 0,
          keptUnverifiable: 1,
          issues: ["journal issue"],
        };
      },
    },
  });
  t.after(() => retention.stop());
  await retention.start();
  await advance(w, retention, 0);
  assert.equal(sweeps, 1);
  await advance(w, retention, w.settings.mailbox.gcIntervalMs);
  assert.equal(sweeps, 2);
  const texts = w.notifier.alerts.map((a) => a.text);
  assert.deepEqual(
    texts.filter((m) => m === "journal issue").length,
    1,
    "alerted once while it persists",
  );
  assert.ok(texts.includes("mailbox issue"));
  await advance(w, retention, w.settings.mailbox.gcIntervalMs);
  assert.equal(sweeps, 3);
  assert.ok(
    w.notifier.alerts.some((a) => /journal sweep failed \(EIO\)/.test(a.text)),
    "a failed pass is an issue, not a crash of the lifecycle",
  );
});

test("retention: each pass sweeps the trace files, and files that stay are one lasting issue (#482)", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  let sweeps = 0;
  let collections = 0;
  let next: () => number = () => 0;
  const retention = new RetentionLifecycle({
    ...w.deps,
    notifier: w.notifier,
    recovery: {
      collectGarbage: async () => {
        collections += 1;
        return empty();
      },
    },
    traceFiles: {
      sweep: () => {
        sweeps += 1;
        return { deleted: 1, temporary: 0, failed: next() };
      },
    },
  });
  t.after(() => retention.stop());
  await retention.start();
  await advance(w, retention, 0);
  assert.equal(sweeps, 1);
  assert.equal(w.notifier.alerts.length, 0, "deleted files are no issue");
  next = () => sweeps; // another number each time: still the same issue
  await advance(w, retention, 2 * w.settings.mailbox.gcIntervalMs);
  assert.equal(sweeps, 3);
  const texts = w.notifier.alerts.map((alert) => alert.text);
  assert.equal(texts.length, 1);
  assert.match(texts[0]!, /trace files could not be deleted.*Check the permissions/s);
  next = () => {
    throw new Error("EIO");
  };
  await advance(w, retention, w.settings.mailbox.gcIntervalMs);
  assert.equal(sweeps, 4);
  await advance(w, retention, w.settings.mailbox.gcIntervalMs);
  assert.equal(sweeps, 5);
  assert.equal(collections, 5, "a sweep that throws does not stop the rest of the pass");
  assert.equal(w.notifier.alerts.length, 1, "and is the same issue");
});
