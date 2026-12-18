// The owner watcher's use of the journal shadow (ports/journal-shadow.ts): it only reports what its
// own walk found changed, and nothing the shadow does changes what the walk delivers.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { JournalShadow, ObservedChange, ShadowStats } from "../ports/journal-shadow.ts";
import { serviceWorld, type ServiceWorld } from "../../test/support/service-harness.ts";
import {
  addAgent,
  pollWatchers,
  writeOwnerMessage,
  writeResult,
} from "../../test/support/messaging-world.ts";
import { settle } from "../../test/support/status-world.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { KINDS } from "../kinds/registry.ts";
import { OwnerWatcher } from "./owner-watcher.ts";

const ZERO: ShadowStats = {
  matched: 0,
  unannounced: 0,
  unattributed: 0,
  noticeOnly: 0,
  gaps: 0,
  tornCompleted: 0,
  seriesSeen: 0,
  seriesCreated: 0,
  seriesRemoved: 0,
  pending: 0,
  gapHistogram: { boundsUs: [], counts: [] },
};

class RecordingShadow implements JournalShadow {
  /** The mailbox names of each observe call. */
  readonly observed: string[][] = [];
  /** Every change reported, as `<mailbox>:<change>`. */
  readonly changes: string[] = [];
  polls = 0;
  closes = 0;
  observe(changed: readonly ObservedChange[]): void {
    this.observed.push(changed.map((c) => c.mailbox));
    for (const c of changed)
      for (const change of c.changes) this.changes.push(`${c.mailbox}:${change}`);
  }
  poll(): void {
    this.polls += 1;
  }
  stats(): ShadowStats {
    return ZERO;
  }
  close(): void {
    this.closes += 1;
  }
}

class ThrowingShadow extends RecordingShadow {
  override observe(): void {
    throw new Error("observe broke");
  }
  override poll(): void {
    throw new Error("poll broke");
  }
  override close(): void {
    throw new Error("close broke");
  }
}

const world = (t: { after(fn: () => unknown): void }): ServiceWorld => {
  const w = serviceWorld({ settings: settingsWith() });
  t.after(w.cleanup);
  return w;
};

/** The same script every time; returns what the owner was told and what was marked. */
async function script(w: ServiceWorld, shadow?: JournalShadow) {
  const agent = await addAgent(w, "worker");
  await writeOwnerMessage(w, agent, { text: "before start" });
  const watcher = new OwnerWatcher({
    ...w.deps,
    store: w.store,
    notifier: w.notifier,
    ...(shadow ? { shadow } : {}),
  });
  await watcher.start();
  await settle();
  const stored = await writeResult(w, agent, { text: "after start" });
  pollWatchers(w);
  await settle();
  const second = await addAgent(w, "second");
  await writeResult(w, second, { text: "from a new agent" });
  pollWatchers(w);
  await settle();
  await watcher.stop();
  return {
    agent,
    second,
    delivered: w.notifier.delivered.map((n) => ({
      kind: n.kind,
      from: n.from,
      content: n.content,
    })),
    alerts: w.notifier.alerts.length,
    marked: w.store.isProcessed(agent.mailbox, "owner", stored.record.id),
  };
}

test("the walk delivers the same with a shadow, a throwing shadow and none", async (t) => {
  const none = await script(world(t));
  const recording = new RecordingShadow();
  const withShadow = await script(world(t), recording);
  const throwing = new ThrowingShadow();
  const w = world(t);
  const broken = await script(w, throwing);
  const shape = (r: typeof none) => ({ ...r, agent: undefined, second: undefined });
  assert.deepEqual(shape(withShadow), shape(none));
  assert.deepEqual(shape(broken), shape(none));
  assert.equal(none.delivered.length, 3, "the script delivered something to compare");
  assert.ok(recording.polls > 0, "the shadow was driven");
  const warned = w.logger.at("warn").filter((l) => l.message.includes("journal shadow"));
  assert.ok(warned.length > 0, "a failing shadow is reported to the operator");
  assert.match(warned[0]!.message, /journal\.mode to scan/);
});

test("the shadow hears only the mailboxes the walk found changed, by directory name", async (t) => {
  const w = world(t);
  const shadow = new RecordingShadow();
  const agent = await addAgent(w, "worker");
  const watcher = new OwnerWatcher({ ...w.deps, store: w.store, notifier: w.notifier, shadow });
  await watcher.start();
  await settle();
  assert.deepEqual(shadow.observed, [], "mailboxes that existed at the first scan are not changes");
  assert.ok(shadow.polls >= 1, "the shadow is polled at start so its baseline precedes the walk");
  await writeResult(w, agent, { text: "news" });
  pollWatchers(w);
  await settle();
  const names = shadow.observed.flat();
  assert.ok(names.length > 0);
  for (const name of names) assert.match(name, /^[0-9a-f]{32}$/);
  assert.ok(
    names.every((n) => agent.mailbox.endsWith(n)),
    "only the changed mailbox is reported",
  );
  const fresh = await addAgent(w, "second");
  pollWatchers(w);
  await settle();
  assert.ok(
    shadow.observed.flat().some((n) => fresh.mailbox.endsWith(n)),
    "a mailbox created after the first scan is a change",
  );
  await watcher.stop();
  assert.equal(shadow.closes, 1, "stop closes the shadow the watcher was given");
});

test("a watch wake-up whose changes are empty is not reported to the shadow", async (t) => {
  const w = world(t);
  const shadow = new RecordingShadow();
  const agent = await addAgent(w, "worker");
  const watcher = new OwnerWatcher({ ...w.deps, store: w.store, notifier: w.notifier, shadow });
  await watcher.start();
  await settle();
  // Only a kind directory's sequence counter moves: the watch wakes, and that is no class of
  // change (#293), so its callback gets an empty list.
  const directory = KINDS.find((k) => k.name === "result")!.storage.directory;
  mkdirSync(join(agent.mailbox, directory), { recursive: true });
  writeFileSync(join(agent.mailbox, directory, ".seq"), "7");
  pollWatchers(w);
  await settle();
  await watcher.stop();
  assert.deepEqual(shadow.changes, [], "an empty wake-up is not a walk change");
});

test("the shadow hears what changed: the child's record, then the owner's processed mark", async (t) => {
  const w = world(t);
  const shadow = new RecordingShadow();
  const agent = await addAgent(w, "worker");
  const watcher = new OwnerWatcher({ ...w.deps, store: w.store, notifier: w.notifier, shadow });
  await watcher.start();
  await settle();
  const stored = await writeResult(w, agent, { text: "news" });
  pollWatchers(w);
  await settle();
  pollWatchers(w);
  await settle();
  await watcher.stop();
  assert.ok(w.store.isProcessed(agent.mailbox, "owner", stored.record.id));
  const name = agent.mailbox.split(/[\\/]/).pop()!;
  const seen = new Set(shadow.changes);
  const directory = KINDS.find((k) => k.name === "result")!.storage.directory;
  assert.ok(
    seen.has(`${name}:record:${directory}`),
    `a record in ${directory}: ${[...seen].join(" ")}`,
  );
  assert.ok(seen.has(`${name}:processed`), `the owner's processed mark: ${[...seen].join(" ")}`);
});

test("without a shadow the watcher behaves as before", async (t) => {
  const w = world(t);
  const r = await script(w);
  assert.equal(r.delivered.length, 3);
  assert.equal(w.logger.at("warn").filter((l) => l.message.includes("journal shadow")).length, 0);
});

test("watch events inside one interval make one poll, and the next interval polls again", async (t) => {
  const w = world(t);
  const shadow = new RecordingShadow();
  const agent = await addAgent(w, "worker");
  const watcher = new OwnerWatcher({ ...w.deps, store: w.store, notifier: w.notifier, shadow });
  await watcher.start();
  await settle();
  const afterStart = shadow.polls;
  // Three base polls of the fake clock: well inside journal.noticeGraceMs, so no assertion sits on the boundary.
  const inside = 3;
  assert.ok(inside * w.settings.mailbox.watchFallbackPollMs < w.settings.journal.noticeGraceMs);
  for (let n = 0; n < inside; n++) {
    await writeResult(w, agent, { text: `news ${n}`, requestId: w.ids.uuid() });
    pollWatchers(w);
    await settle();
  }
  assert.ok(shadow.observed.length >= 3, "the walk reported several changes");
  assert.equal(shadow.polls, afterStart, "no further poll inside journal.noticeGraceMs");
  // Now clearly past the interval since the last poll (grace plus the three polls above).
  w.clock.advance(w.settings.journal.noticeGraceMs);
  await writeResult(w, agent, { text: "later", requestId: w.ids.uuid() });
  pollWatchers(w);
  await settle();
  assert.equal(
    shadow.polls - afterStart,
    1,
    "one poll once the interval has passed, not one per event",
  );
  await watcher.stop();
});
