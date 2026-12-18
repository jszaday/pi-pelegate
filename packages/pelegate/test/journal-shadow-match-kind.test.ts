// The real journal shadow under the real owner watcher, with the owner's own store announcing its
// writes through a real journal notifier (#289). A child from an older build (a store with no notice
// sink) sends its owner a message: the owner marks it processed, and that write's own `processed`
// notice names the same mailbox. It must not explain the child's record, so the shadow still counts
// the child unannounced. The twin, a child that announces, under the same owner traffic (processed
// marks and a steer the owner appends to the child's mailbox) must count nothing unannounced.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { KINDS } from "../src/kinds/registry.ts";
import type { SteerRecord } from "../src/ports/records.ts";
import { OwnerWatcher } from "../src/services/owner-watcher.ts";
import { createJournalNotifier, type JournalNotifier } from "../src/store/journal-notifier.ts";
import { createJournalShadow } from "../src/store/journal-shadow.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { addAgent, pollWatchers, writeOwnerMessage } from "./support/messaging-world.ts";
import { serviceWorld, type ServiceWorld } from "./support/service-harness.ts";
import { settle } from "./support/status-world.ts";
import { settingsWith } from "./support/store-fixtures.ts";

type Hooks = { after(fn: () => unknown): void };

function notifier(w: ServiceWorld, hostId: string): JournalNotifier {
  return createJournalNotifier({
    dataRoot: w.dir,
    settings: () => w.settings,
    clock: w.clock,
    logger: w.logger,
    host: () => ({ ok: true, hostId, hostname: hostId }),
    runId: () => randomUUID(),
    pid: process.pid,
    schedule: (fn) => fn(),
    version: "9.9.9-test",
  });
}

/** A second process's store over the world's roots, announcing through `notices` when given. */
function storeOf(w: ServiceWorld, notices?: JournalNotifier): FileMailboxStore {
  return new FileMailboxStore({
    mailboxRoot: join(w.dir, "mailboxes"),
    peersRoot: join(w.dir, "peers"),
    locksDir: join(w.dir, "locks"),
    kinds: KINDS,
    settings: () => w.settings,
    clock: w.clock,
    logger: w.logger,
    ...(notices ? { notices } : {}),
  });
}

async function run(t: Hooks, childAnnounces: boolean) {
  const w = serviceWorld({ settings: settingsWith({ journal: { mode: "shadow" } }) });
  t.after(w.cleanup);
  const ownerJournal = notifier(w, "owner-host");
  const childJournal = childAnnounces ? notifier(w, "child-host") : undefined;
  t.after(() => {
    ownerJournal.close();
    childJournal?.close();
  });
  const ownerStore = storeOf(w, ownerJournal);
  // The child's writes: w.store has no sink (an older build) unless the child announces.
  const child: ServiceWorld = childJournal ? { ...w, store: storeOf(w, childJournal) } : w;
  // The owner spawns the child: its first writes are the owner's, announced.
  const agent = await addAgent({ ...w, store: ownerStore }, "worker");
  const shadow = createJournalShadow({
    journalDir: join(w.dir, "journal"),
    locksDir: join(w.dir, "locks"),
    hostId: "owner-host",
    settings: () => w.settings,
    clock: w.clock,
    logger: w.logger,
  });
  const watcher = new OwnerWatcher({ ...w.deps, store: ownerStore, notifier: w.notifier, shadow });
  await watcher.start();
  await settle();
  for (let n = 0; n < 2; n++) {
    await writeOwnerMessage(child, agent, { text: `note ${n}`, requestId: agent.requestId });
    pollWatchers(w);
    await settle();
    pollWatchers(w);
    await settle();
  }
  // The owner steers the child; an announcing child then marks the steer processed.
  const steer: SteerRecord = {
    version: 1,
    id: w.ids.uuid(),
    runId: agent.runId,
    ownerSessionId: "owner-session",
    scopeId: w.identity.scopeId,
    label: agent.label,
    createdAt: w.clock.now(),
    kind: "steer",
    requestId: agent.requestId,
    text: "change course",
  };
  const stored = await ownerStore.append(agent.mailbox, "steer", steer);
  pollWatchers(w);
  await settle();
  if (childAnnounces) {
    await child.store.markProcessed(agent.mailbox, "child", stored.record.id);
    pollWatchers(w);
    await settle();
  }
  w.clock.advance(w.settings.journal.noticeGraceMs * 3);
  await settle();
  const delivered = w.notifier.delivered.length;
  await watcher.stop();
  // The shadow logs its first unannounced change once, naming the mailbox and the change.
  const unannounced = w.logger
    .at("debug")
    .filter((l) => /found a change no notice announced/.test(l.message))
    .map((l) => l.fields);
  const mailbox = agent.mailbox.split(/[\\/]/).pop();
  return { stats: shadow.stats(), delivered, unannounced, mailbox };
}

test("an older-build child's message is unannounced although the owner's processed notice names its mailbox", async (t) => {
  const r = await run(t, false);
  assert.equal(r.delivered, 2, "the owner delivered both messages");
  assert.equal(r.stats.unannounced, 1, JSON.stringify(r.stats));
  assert.equal(r.stats.unattributed, 0, JSON.stringify(r.stats));
  // What was unannounced is the child's record, not a watch wake-up that changed nothing.
  assert.deepEqual(r.unannounced, [{ mailbox: r.mailbox, change: "record:to-owner" }]);
});

test("an announcing child under the same owner traffic is matched, never unannounced (negative control)", async (t) => {
  const r = await run(t, true);
  assert.equal(r.delivered, 2, "the owner delivered both messages");
  assert.equal(r.stats.matched, 4, JSON.stringify(r.stats));
  assert.equal(r.stats.unannounced, 0, JSON.stringify(r.stats));
  assert.equal(r.stats.unattributed, 0, JSON.stringify(r.stats));
  assert.equal(r.stats.pending, 0, JSON.stringify(r.stats));
  assert.deepEqual(r.unannounced, []);
});
