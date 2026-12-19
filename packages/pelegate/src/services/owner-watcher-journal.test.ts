// The owner watcher's discovery (#279, docs/design-mailbox-journal.md sections 5.4, 5.6 and 7.2):
// delivery driven by the journal follower's changed mailboxes, with the reconcile scan as its backstop.
// The follower here is a stand-in that delivers the batches a test queues; the reconcile scheduler
// and the store are the real ones. The real follower over a real journal is in
// test/journal-owner-delivery.test.ts.
import assert from "node:assert/strict";
import { basename } from "node:path";
import test from "node:test";
import { scopeDigest } from "../journal/notice.ts";
import type { ChangedMailbox, JournalBatch, JournalSubscriber } from "../ports/journal-follower.ts";
import type { MailboxStore } from "../ports/store.ts";
import {
  addAgent,
  writeOwnerMessage,
  writeResult,
  type TestAgent,
} from "../../test/support/messaging-world.ts";
import { serviceWorld, type ServiceWorld } from "../../test/support/service-harness.ts";
import { settle } from "../../test/support/status-world.ts";
import { agentState, RUN_ID, settingsWith } from "../../test/support/store-fixtures.ts";
import { createReconcileScheduler } from "./journal-reconcile.ts";
import { OwnerWatcher } from "./owner-watcher.ts";

type Hooks = { after(fn: () => unknown): void };

/** Delivers the batches a test queued, one per poll, to every subscriber; an empty one otherwise. */
class StubFollower {
  #subscribers: JournalSubscriber[] = [];
  readonly #queue: JournalBatch[] = [];
  polls = 0;
  /** Open `wakeOnChange` holds. */
  holds = 0;
  onPoll?: () => void;
  /** `wakeOnChange` calls ever made. */
  taken = 0;
  scopeDigest(scopeId: string): string {
    return scopeDigest(scopeId);
  }
  wakeOnChange(): () => void {
    this.taken += 1;
    this.holds += 1;
    return () => void (this.holds -= 1);
  }
  subscribe(subscriber: JournalSubscriber): () => void {
    this.#subscribers.push(subscriber);
    return () => {
      this.#subscribers = this.#subscribers.filter((s) => s !== subscriber);
    };
  }
  poll(): void {
    this.polls += 1;
    this.onPoll?.();
    this.deliver(this.#queue.shift() ?? batch([]));
  }
  /** Queues a batch naming these mailboxes for the next poll. */
  announce(changed: readonly ChangedMailbox[], over: Partial<JournalBatch> = {}): void {
    this.#queue.push(batch(changed, over));
  }
  /** A batch another subscriber's poll caused: every subscriber hears it. */
  deliver(b: JournalBatch): void {
    for (const subscriber of this.#subscribers) subscriber(b);
  }
}

function batch(changed: readonly ChangedMailbox[], over: Partial<JournalBatch> = {}): JournalBatch {
  return {
    at: 0,
    active: true,
    complete: true,
    changed,
    reconcile: [],
    series: { found: 0, created: 0, tornCompleted: 0 },
    ...over,
  };
}

/** A mailbox its notices named, none of them with a scope digest (see `scoped`). */
const named = (mailbox: string, ...kinds: string[]): ChangedMailbox => ({
  mailbox: basename(mailbox),
  notices: Math.max(kinds.length, 1),
  kinds: kinds.length > 0 ? kinds : ["record:result"],
  gapsUs: [],
  scopes: [],
  unscoped: true,
});

/** The same, its notices carrying these scopes' digests and none without one. */
const scoped = (changed: ChangedMailbox, ...scopeIds: string[]): ChangedMailbox => ({
  ...changed,
  scopes: scopeIds.map(scopeDigest),
  unscoped: false,
});

/** Every store call the watcher makes, with its first argument when that is a string. */
function spied(store: MailboxStore): {
  store: MailboxStore;
  calls: { method: string; arg?: string }[];
} {
  const calls: { method: string; arg?: string }[] = [];
  const proxy = new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const arg = typeof args[0] === "string" ? args[0] : undefined;
        calls.push({ method: String(prop), ...(arg === undefined ? {} : { arg }) });
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { store: proxy, calls };
}

interface JournalWorld {
  w: ServiceWorld;
  follower: StubFollower;
  calls: { method: string; arg?: string }[];
  watcher: OwnerWatcher;
  /** One follower poll interval. */
  tick(): Promise<void>;
}

async function journalWorld(
  t: Hooks,
  options: {
    agents?: string[];
    reconcile?: boolean;
    claimDelivery?: (mailbox: string) => (() => void) | undefined;
    patch?: Parameters<typeof settingsWith>[0];
  } = {},
): Promise<JournalWorld & { agents: TestAgent[] }> {
  const w = serviceWorld({ settings: settingsWith(options.patch) });
  t.after(w.cleanup);
  const agents: TestAgent[] = [];
  for (const label of options.agents ?? []) agents.push(await addAgent(w, label));
  const follower = new StubFollower();
  const spy = spied(w.store);
  follower.onPoll = () => void spy.calls.push({ method: "follower.poll" });
  const reconcile = createReconcileScheduler({
    clock: w.clock,
    logger: w.logger,
    settings: w.settings,
    store: w.store,
    scopeId: w.identity.scopeId,
  });
  const watcher = new OwnerWatcher({
    ...w.deps,
    store: spy.store,
    notifier: w.notifier,
    ...(options.claimDelivery ? { claimDelivery: options.claimDelivery } : {}),
    journal: {
      follower,
      // Without it the watcher hears no reconcile scan (the mutation the fault test names).
      reconcile: options.reconcile === false ? { subscribe: () => () => undefined } : reconcile,
    },
  });
  await watcher.start();
  await reconcile.start();
  w.clock.advance(0); // the scheduler's start scan
  await settle();
  t.after(async () => {
    await watcher.stop();
    await reconcile.stop();
  });
  return {
    w,
    agents,
    follower,
    calls: spy.calls,
    watcher,
    tick: async () => {
      w.clock.advance(w.settings.mailbox.watchFallbackPollMs);
      await settle();
    },
  };
}

const quiet = (w: ServiceWorld) => ({
  alerts: w.notifier.alerts.map((a) => a.text),
  errors: w.logger.at("error").map((l) => l.message),
  warnings: w.logger.at("warn").map((l) => l.message),
});

// Mutation tried: #hear walks every owned mailbox (`this.#sync(run)`) instead of draining what the
// batch named. Fails: the calls touch a and c and include a scan.
test("a changed set drains only the mailbox it names", async (t) => {
  const j = await journalWorld(t, { agents: ["a", "b", "c"] });
  const [, b] = j.agents;
  j.calls.length = 0;
  await writeResult(j.w, b!, { text: "from b" });
  j.follower.announce([named(b!.mailbox)]);
  await j.tick();
  assert.deepEqual(
    j.w.notifier.delivered.map((n) => n.from),
    ["b"],
  );
  const touched = new Set(
    j.calls.map((c) => c.arg).filter((arg): arg is string => arg?.startsWith(j.w.dir) ?? false),
  );
  assert.deepEqual([...touched], [b!.mailbox], JSON.stringify(j.calls));
  assert.equal(
    j.calls.filter((c) => c.method === "scan").length,
    0,
    "no walk: one batch costs no listing of the scope",
  );
  assert.equal(j.calls.filter((c) => c.method === "watch" || c.method === "watchAll").length, 0);
});

// Mutation tried: start() subscribes to the reconcile scheduler but #reconciled returns at once
// (and, separately, `reconcile: false` here). Fails: nothing is delivered at journal.reconcileMs.
test("a record whose notice was dropped is delivered by the reconcile scan, within journal.reconcileMs", async (t) => {
  const j = await journalWorld(t, { agents: ["worker"] });
  const writtenAt = j.w.clock.now();
  await writeResult(j.w, j.agents[0]!, { text: "its notice was lost" });
  const poll = j.w.settings.mailbox.watchFallbackPollMs;
  const reconcileMs = j.w.settings.journal.reconcileMs;
  // Every poll before the interval finds nothing: the journal never named the mailbox.
  for (let at = poll; at < reconcileMs; at += poll) await j.tick();
  assert.equal(
    j.w.notifier.delivered.length,
    0,
    "no notice, no delivery before the reconcile scan",
  );
  assert.ok(j.follower.polls >= reconcileMs / poll - 1, "the journal was polled meanwhile");
  j.w.clock.advance(reconcileMs - (j.w.clock.now() - writtenAt));
  await settle();
  assert.deepEqual(
    j.w.notifier.delivered.map((n) => n.kind),
    ["result"],
  );
  assert.ok(j.w.clock.now() - writtenAt <= reconcileMs);
});

test("control: the fault test's record is not delivered without the reconcile scan", async (t) => {
  const j = await journalWorld(t, { agents: ["worker"], reconcile: false });
  await writeResult(j.w, j.agents[0]!);
  j.w.clock.advance(j.w.settings.journal.reconcileMs * 2);
  await settle();
  assert.equal(j.w.notifier.delivered.length, 0);
});

// Mutations tried: #adopt without `if (state === undefined) return false` (a TypeError reaches the
// guard, which logs an error), and #drainMailbox treating a missing state as a problem (an alert).
test("a notice for a vanished, unknown or malformed mailbox is a no-op", async (t) => {
  const j = await journalWorld(t, { agents: ["gone", "kept"] });
  const [gone, kept] = j.agents;
  await writeResult(j.w, kept!, { text: "still here" });
  j.w.store.remove(gone!.mailbox);
  const never = j.w.store.locate(j.w.identity.scopeId, "never-existed");
  j.follower.announce([
    named(gone!.mailbox, "removed"),
    named(never, "created", "state"),
    {
      mailbox: "not-a-mailbox-name",
      notices: 1,
      kinds: ["unknown"],
      gapsUs: [],
      scopes: [],
      unscoped: true,
    },
    named(kept!.mailbox),
  ]);
  await j.tick();
  assert.deepEqual(quiet(j.w), { alerts: [], errors: [], warnings: [] });
  assert.deepEqual(
    j.w.notifier.delivered.map((n) => n.from),
    ["kept"],
    "the other mailboxes of the batch are still drained",
  );
  // The reconcile scan forgets the vanished mailbox, still without a word.
  j.w.clock.advance(j.w.settings.journal.reconcileMs);
  await settle();
  assert.deepEqual(quiet(j.w), { alerts: [], errors: [], warnings: [] });
});

// Mutation tried: #hear drains only `run.known` mailboxes (no #adopt). Fails: the new child's result
// waits for the reconcile scan.
test("a child started after the last walk is adopted from its notices and delivered at once", async (t) => {
  const j = await journalWorld(t);
  const child = await addAgent(j.w, "late");
  await writeResult(j.w, child, { text: "from a child no walk has listed" });
  j.follower.announce([
    named(child.mailbox, "created", "state", "record:request", "record:result"),
  ]);
  await j.tick();
  assert.deepEqual(
    j.w.notifier.delivered.map((n) => n.from),
    ["late"],
  );
});

// A finished agent's mailbox needs no parking (#143 parked it on the store watch, removed by #320):
// a mailbox no notice names is not read. Mutation tried:
// #drainMailbox returns early for an exited agent once its cursor is set (as a parked mailbox would
// without its wake-up). Fails: the late record is not delivered.
test("an exited agent is not read between notices, and its late record is delivered from its notice", async (t) => {
  const j = await journalWorld(t);
  const agent = await addAgent(j.w, "worker", { lifecycle: "exited" });
  await writeResult(j.w, agent, { text: "last words" });
  j.follower.announce([named(agent.mailbox, "created", "state", "record:result")]);
  await j.tick();
  assert.equal(j.w.notifier.delivered.length, 1);
  j.calls.length = 0;
  for (let i = 0; i < 3; i++) await j.tick();
  assert.deepEqual(
    j.calls.filter((c) => c.arg === agent.mailbox),
    [],
    "an unchanged finished mailbox is not read",
  );
  await writeOwnerMessage(j.w, agent, { text: "late word" });
  j.follower.announce([named(agent.mailbox, "record:ownerMessage")]);
  await j.tick();
  assert.deepEqual(
    j.w.notifier.delivered.map((n) => n.kind),
    ["result", "ownerMessage"],
  );
});

// Mutation tried: #adopt without the foreign cache (no `run.foreign` check). Fails: the record
// notice reads the other owner's state again.
test("another owner's mailbox costs one state read, and again only after a notice that can change its owner", async (t) => {
  const j = await journalWorld(t);
  const mailbox = j.w.store.locate(j.w.identity.scopeId, "theirs");
  j.w.store.claim(mailbox)();
  j.w.store.writeState(
    mailbox,
    agentState({ label: "theirs", scopeId: j.w.identity.scopeId, ownerSessionId: "another-owner" }),
  );
  const reads = () => j.calls.filter((c) => c.method === "readState" && c.arg === mailbox).length;
  j.follower.announce([named(mailbox, "created", "state")]);
  await j.tick();
  assert.equal(reads(), 1);
  j.follower.announce([named(mailbox, "record:result", "processed")]);
  await j.tick();
  assert.equal(reads(), 1, "a record or a mark cannot make it ours: not read again");
  j.follower.announce([named(mailbox, "reset", "state")]);
  await j.tick();
  assert.equal(reads(), 2, "a state change can: read again");
  assert.equal(j.w.notifier.delivered.length, 0);
});

// Mutation tried: start() opens `store.watchAll` (or a per-mailbox watch). Fails: the count below
// is not zero.
test("the watcher watches no mailbox", async (t) => {
  const j = await journalWorld(t, { agents: ["a", "b"] });
  const watches = j.calls.filter((c) => c.method === "watch" || c.method === "watchAll");
  assert.equal(watches.length, 0);
});

// Mutation tried: #hear does not re-arm the poll timer (only #pollJournal does). Fails: the watcher
// polls on its own beat although another subscriber's polls keep delivering batches.
test("the follower is polled once per interval, and a batch another subscriber caused postpones the next poll", async (t) => {
  const j = await journalWorld(t, { agents: ["a"] });
  const poll = j.w.settings.mailbox.watchFallbackPollMs;
  const before = j.follower.polls;
  for (let i = 0; i < 5; i++) await j.tick();
  assert.equal(j.follower.polls - before, 5, "one poll per interval while nobody else polls");
  const quietFrom = j.follower.polls;
  // Another consumer polls just before each of the watcher's polls is due.
  for (let i = 0; i < 5; i++) {
    j.w.clock.advance(poll - 1);
    j.follower.deliver(batch([]));
    await settle();
  }
  assert.equal(j.follower.polls, quietFrom, "batches from other polls stood in for the watcher's");
  j.w.clock.advance(poll);
  await settle();
  assert.equal(j.follower.polls, quietFrom + 1, "the watcher polls once the others stop");
});

// Mutations tried: #hear drains the named mailboxes of an inactive batch too, and logs every time;
// the poll re-armed only by active batches with the `if (!run.poll)` fallback removed (polling stops
// after the first inactive batch, so the active batch is never read); `run.inactive` never reset (no
// second warning).
test("an inactive journal is logged once per inactive stretch, delivery falls back to the reconcile scan, and polling goes on", async (t) => {
  const j = await journalWorld(t, { agents: ["worker"] });
  const worker = j.agents[0]!;
  const warnings = () =>
    j.w.logger.at("warn").filter((l) => l.message.includes("not being followed")).length;
  const startedAt = j.w.clock.now();
  await writeOwnerMessage(j.w, worker, { text: "while the journal is not followed" });
  for (let i = 0; i < 3; i++) {
    j.follower.announce([], { active: false });
    await j.tick();
  }
  assert.equal(warnings(), 1);
  assert.equal(j.w.notifier.delivered.length, 0);
  // The journal is followed again: the next poll reads a batch naming the mailbox.
  j.follower.announce([named(worker.mailbox, "record:ownerMessage")]);
  await j.tick();
  assert.equal(
    j.w.notifier.delivered.length,
    1,
    "delivered by the poll after the inactive stretch",
  );
  assert.ok(j.w.clock.now() - startedAt < j.w.settings.journal.reconcileMs / 2);
  // A second inactive stretch is logged again.
  j.follower.announce([], { active: false });
  await j.tick();
  assert.equal(warnings(), 2);
  await writeOwnerMessage(j.w, worker, { text: "during the second stretch" });
  j.w.clock.advance(j.w.settings.journal.reconcileMs);
  await settle();
  assert.equal(j.w.notifier.delivered.length, 2, "the reconcile scan delivers meanwhile");
});

// A mailbox in another scope that names this session as its owner is not this session's (the scan
// path never lists another scope). Mutation tried: #adopt without `|| state.scopeId !==
// identity.scopeId`. Fails: its result is delivered.
test("a mailbox of another scope naming this session as owner is not adopted", async (t) => {
  const j = await journalWorld(t);
  const scopeId = "another-scope";
  const mailbox = j.w.store.locate(scopeId, "elsewhere");
  j.w.store.claim(mailbox)();
  const state = agentState({
    label: "elsewhere",
    scopeId,
    ownerSessionId: j.w.identity.sessionId,
    runId: RUN_ID,
  });
  j.w.store.writeState(mailbox, state);
  await writeResult(j.w, {
    label: "elsewhere",
    mailbox,
    requestId: j.w.ids.uuid(),
    runId: RUN_ID,
  });
  j.follower.announce([named(mailbox, "created", "state", "record:result")]);
  await j.tick();
  assert.equal(j.w.notifier.delivered.length, 0);
});

// Mutation tried (#343): #adopt without the `mayConcernScope` check. Fails: the foreign-digest
// notices read the state. The control (no digest) reads it once, as before #343.
test("an unknown mailbox named only with another scope's digest costs no state read", async (t) => {
  const j = await journalWorld(t);
  const scopeId = "another-scope";
  const mailbox = j.w.store.locate(scopeId, "elsewhere");
  j.w.store.claim(mailbox)();
  j.w.store.writeState(
    mailbox,
    agentState({ label: "elsewhere", scopeId, ownerSessionId: j.w.identity.sessionId }),
  );
  const reads = () => j.calls.filter((c) => c.arg === mailbox).length;
  j.follower.announce([scoped(named(mailbox, "created", "state", "record:result"), scopeId)]);
  await j.tick();
  assert.equal(reads(), 0, "not read at all");
  j.follower.announce([named(mailbox, "state")]);
  await j.tick();
  assert.equal(reads(), 1, "control: a notice with no digest is read once");
  assert.equal(j.w.notifier.delivered.length, 0);
});

// Mutation tried (#343): a filter that needs every digest to be ours. Fails: the second child is
// not adopted. (Children adopted from notices with no digest are the tests above.)
test("a child named with our digest, alone or beside another scope's, is adopted", async (t) => {
  const j = await journalWorld(t);
  const own = j.w.identity.scopeId;
  const first = await addAgent(j.w, "first");
  await writeResult(j.w, first, { text: "ours" });
  j.follower.announce([scoped(named(first.mailbox, "created", "state", "record:result"), own)]);
  await j.tick();
  const second = await addAgent(j.w, "second");
  await writeResult(j.w, second, { text: "ours, beside a colliding digest" });
  j.follower.announce([
    scoped(named(second.mailbox, "created", "state", "record:result"), "another-scope", own),
  ]);
  await j.tick();
  assert.deepEqual(
    j.w.notifier.delivered.map((n) => n.from),
    ["first", "second"],
  );
});

// The reconcile scan forgets a mailbox it no longer lists (#forget): its delivery lock is released
// and a mailbox recreated under the same name and run starts from sequence 1 again. Mutations tried:
// #walkJournal never forgets; #forget keeps the claim; #forget keeps the cursor. Each fails below.
test("a mailbox that vanished is forgotten at the reconcile scan, so a recreated one starts fresh", async (t) => {
  const claimed = new Set<string>();
  const j = await journalWorld(t, {
    agents: ["worker"],
    claimDelivery: (mailbox) => {
      claimed.add(mailbox);
      return () => void claimed.delete(mailbox);
    },
  });
  const worker = j.agents[0]!;
  j.w.notifier.holdReceipts = true; // its mark waits, so the delivery lock stays held
  await writeResult(j.w, worker, { text: "first run" });
  j.follower.announce([named(worker.mailbox)]);
  await j.tick();
  assert.equal(j.w.notifier.delivered.length, 1);
  assert.ok(claimed.has(worker.mailbox), "the lock is held while the mark waits");
  j.w.store.remove(worker.mailbox);
  j.w.clock.advance(j.w.settings.journal.reconcileMs);
  await settle();
  assert.equal(claimed.has(worker.mailbox), false, "forgetting released the lock");
  // Same label, same run id: only a forgotten cursor lets sequence 1 through again.
  const again = await addAgent(j.w, "worker");
  await writeResult(j.w, again, { text: "recreated" });
  j.follower.announce([named(again.mailbox, "created", "state", "record:result")]);
  await j.tick();
  assert.equal(j.w.notifier.delivered.length, 2);
  assert.match(j.w.notifier.delivered[1]!.content, /recreated/);
});

// Every reconcile scan retries a spent record. Mutation tried: the warning not
// gated on the bounded attempts. Fails: one more warning per scan.
test("a notifier that keeps rejecting warns once per attempt up to the bound, not at every reconcile scan", async (t) => {
  const j = await journalWorld(t, {
    agents: ["worker"],
    patch: { mailbox: { deliveryMaxAttempts: 3 } },
  });
  j.w.notifier.failDeliveryWith = new Error("pi is busy");
  await writeResult(j.w, j.agents[0]!);
  j.follower.announce([named(j.agents[0]!.mailbox)]);
  await j.tick();
  for (let i = 0; i < 4; i++) j.w.clock.advance(j.w.settings.mailbox.deliveryRetryMs);
  await settle();
  const rejected = () =>
    j.w.logger.at("warn").filter((l) => l.message.includes("notifier rejected")).length;
  assert.equal(rejected(), 3);
  const alerts = j.w.notifier.alerts.filter((a) => /could not deliver/.test(a.text));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.text, /every reconcile scan/);
  for (let i = 0; i < 3; i++) j.w.clock.advance(j.w.settings.journal.reconcileMs);
  await settle();
  assert.equal(rejected(), 3, "the reconcile scans retried quietly");
  assert.equal(j.w.notifier.delivered.length, 0);
});

// #310: the early-poll hold is taken only while this owner has an unsettled child, so a leaf agent
// or an idle owner watches nothing. Mutations tried: `#holdWake` not called after a batch (no hold
// once a child starts running); the unsettled set never shrinks (`run.unsettled.delete` on a settled
// state removed: the hold outlives the last child); the release not waiting for a timer poll that
// starts with no unsettled child (`idle &&` removed: the poll whose batch settled the child releases
// it); the run guard does not release it (the hold outlives stop()).
test("the watcher holds the follower's early polls only while it has an unsettled child", async (t) => {
  const j = await journalWorld(t, { agents: ["a"] });
  const [a] = j.agents;
  assert.equal(j.follower.holds, 1, "a running child: held after the first walk");

  // The child settles: the batch that names it does not release; the next timer poll does.
  const stateOf = () => j.w.store.readState(a!.mailbox)!;
  j.w.store.writeState(a!.mailbox, { ...stateOf(), lifecycle: "settled" });
  j.follower.announce([named(a!.mailbox, "state")]);
  await j.tick();
  assert.equal(j.follower.holds, 1, "not released by the batch itself");
  await j.tick();
  assert.equal(j.follower.holds, 0, "released by the timer poll after a quiet interval");

  // A continuation: the child runs again, and the batch that names it takes the hold again.
  j.w.store.writeState(a!.mailbox, { ...stateOf(), lifecycle: "accepted" });
  j.follower.announce([named(a!.mailbox, "state")]);
  await j.tick();
  assert.equal(j.follower.holds, 1, "held again");
  await j.watcher.stop();
  assert.equal(j.follower.holds, 0, "released at stop");
});

// Mutation tried: `#holdWake` ignores the unsettled set (holds whenever the watcher runs).
test("an owner with no child, or only settled ones, holds nothing", async (t) => {
  const none = await journalWorld(t);
  await none.tick();
  assert.equal(none.follower.taken, 0, "a leaf agent watches nothing");
  const settled = await journalWorld(t);
  await addAgent(settled.w, "done", { lifecycle: "settled" });
  await addAgent(settled.w, "gone", { lifecycle: "exited" });
  settled.w.clock.advance(settled.w.settings.journal.reconcileMs);
  await settle();
  await settled.tick();
  assert.equal(settled.follower.taken, 0, "settled and exited children need no early poll");
});

// Section 7.1: record the series' ends, then walk, then tail. Mutation tried: #pollJournal moved
// after the first #sync in start(). Fails: the first scan precedes the first poll.
test("the first walk follows a follower poll, so whatever it misses is announced after it", async (t) => {
  const j = await journalWorld(t, { agents: ["a"] });
  const firstPoll = j.calls.findIndex((c) => c.method === "follower.poll");
  const firstScan = j.calls.findIndex((c) => c.method === "scan");
  assert.ok(firstPoll >= 0 && firstScan >= 0, JSON.stringify(j.calls.slice(0, 5)));
  assert.ok(firstPoll < firstScan, "the baseline poll ran before the first walk");
});
