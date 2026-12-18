// The owner watcher's journal path (#279, docs/design-mailbox-journal.md sections 5.4, 5.6 and 7.2):
// delivery driven by the journal follower's changed mailboxes, with the reconcile scan as its backstop.
// The follower here is a stand-in that delivers the batches a test queues; the reconcile scheduler
// and the store are the real ones. The real follower over a real journal is in
// test/journal-owner-delivery.test.ts.
import assert from "node:assert/strict";
import { basename } from "node:path";
import test from "node:test";
import type { ChangedMailbox, JournalBatch, JournalSubscriber } from "../ports/journal-follower.ts";
import type { JournalShadow, ObservedChange } from "../ports/journal-shadow.ts";
import type { MailboxStore } from "../ports/store.ts";
import {
  addAgent,
  pollWatchers,
  writeOwnerMessage,
  writeResult,
  type TestAgent,
} from "../../test/support/messaging-world.ts";
import { serviceWorld, type ServiceWorld } from "../../test/support/service-harness.ts";
import { settle } from "../../test/support/status-world.ts";
import { agentState, settingsWith } from "../../test/support/store-fixtures.ts";
import { createReconcileScheduler } from "./journal-reconcile.ts";
import { OwnerWatcher } from "./owner-watcher.ts";

type Hooks = { after(fn: () => unknown): void };

/** Delivers the batches a test queued, one per poll, to every subscriber; an empty one otherwise. */
class StubFollower {
  #subscribers: JournalSubscriber[] = [];
  readonly #queue: JournalBatch[] = [];
  polls = 0;
  onPoll?: () => void;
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

const named = (mailbox: string, ...kinds: string[]): ChangedMailbox => ({
  mailbox: basename(mailbox),
  notices: Math.max(kinds.length, 1),
  kinds: kinds.length > 0 ? kinds : ["record:result"],
  gapsUs: [],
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
  /** One follower poll interval of the journal path. */
  tick(): Promise<void>;
}

async function journalWorld(
  t: Hooks,
  options: {
    agents?: string[];
    reconcile?: boolean;
    shadow?: JournalShadow;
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
    ...(options.shadow ? { shadow: options.shadow } : {}),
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
    { mailbox: "not-a-mailbox-name", notices: 1, kinds: ["unknown"], gapsUs: [] },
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

// Mutation tried: start() keeps `store.watchAll` (or the per-mailbox watch) on the journal path.
// Fails: the counts below are not zero. The scan-path control fails if the journal gate is inverted.
test("the journal path watches no mailbox; the scan path watches them all", async (t) => {
  const j = await journalWorld(t, { agents: ["a", "b"] });
  const journalWatches = j.calls.filter((c) => c.method === "watch" || c.method === "watchAll");
  assert.equal(journalWatches.length, 0);

  const w = serviceWorld({ settings: settingsWith() });
  t.after(w.cleanup);
  await addAgent(w, "a");
  await addAgent(w, "b");
  const spy = spied(w.store);
  const scan = new OwnerWatcher({ ...w.deps, store: spy.store, notifier: w.notifier });
  await scan.start();
  t.after(() => scan.stop());
  assert.equal(spy.calls.filter((c) => c.method === "watchAll").length, 1);
  assert.equal(spy.calls.filter((c) => c.method === "watch").length, 2);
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

// Mutation tried: #hear drains the named mailboxes of an inactive batch too, and logs every time.
test("an inactive journal is logged once, and delivery falls back to the reconcile scan", async (t) => {
  const j = await journalWorld(t, { agents: ["worker"] });
  await writeOwnerMessage(j.w, j.agents[0]!, { text: "while the journal is not followed" });
  for (let i = 0; i < 3; i++) {
    j.follower.announce([], { active: false });
    await j.tick();
  }
  const warned = j.w.logger.at("warn").filter((l) => l.message.includes("not being followed"));
  assert.equal(warned.length, 1);
  assert.equal(j.w.notifier.delivered.length, 0);
  j.w.clock.advance(j.w.settings.journal.reconcileMs);
  await settle();
  assert.equal(j.w.notifier.delivered.length, 1);
});

class RecordingShadow implements JournalShadow {
  observed: ObservedChange[][] = [];
  polls = 0;
  closes = 0;
  observe(changed: readonly ObservedChange[]): void {
    this.observed.push([...changed]);
  }
  poll(): void {
    this.polls += 1;
  }
  stats(): ReturnType<JournalShadow["stats"]> {
    throw new Error("not read here");
  }
  close(): void {
    this.closes += 1;
  }
}

// Shadow is a different mode: the shadow compares the walk's changes with notices, and the journal
// path has no walk changes. Mutation tried: the journal path calls #shadowNote after a drain. Fails:
// the shadow is observed and polled.
test("a shadow given with the journal path is never observed or polled, only closed", async (t) => {
  const shadow = new RecordingShadow();
  const j = await journalWorld(t, { agents: ["a"], shadow });
  await writeResult(j.w, j.agents[0]!);
  j.follower.announce([named(j.agents[0]!.mailbox)]);
  await j.tick();
  pollWatchers(j.w);
  await settle();
  assert.equal(j.w.notifier.delivered.length, 1);
  assert.deepEqual(shadow.observed, []);
  assert.equal(shadow.polls, 0);
  await j.watcher.stop();
  assert.equal(shadow.closes, 1, "the watcher still owns it");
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
