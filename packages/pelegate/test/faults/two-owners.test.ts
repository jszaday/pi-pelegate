// Fault injection for two owners in one scope: two pi processes on the same session id, two
// different owner sessions in one scope, two children claiming one mailbox, and two writers
// appending to one mailbox.

import assert from "node:assert/strict";
import { readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { KINDS } from "../../src/kinds/registry.ts";
import type { OwnerNotice } from "../../src/ports/runtime.ts";
import { OwnerWatcher } from "../../src/services/owner-watcher.ts";
import { findOwnedAgent } from "../../src/services/shared/owned-agents.ts";
import { claimProcessLock, ProcessLockOccupiedError } from "../../src/store/lock.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { addAgent, pollWatchers, writeResult } from "../support/messaging-world.ts";
import {
  ownerIdentity,
  RecordingNotifier,
  serviceWorld,
  type ServiceWorld,
} from "../support/service-harness.ts";
import { race } from "./support/store-race.ts";
import { tempDir } from "./support/store-lock.ts";

type After = { after(fn: () => unknown): void };

function world(t: After): ServiceWorld {
  const w = serviceWorld();
  t.after(w.cleanup);
  return w;
}

function watcher(w: ServiceWorld, notifier: RecordingNotifier, sessionId?: string): OwnerWatcher {
  return new OwnerWatcher({
    ...w.deps,
    journal: w.journal,
    identity: sessionId ? ownerIdentity({ agentDir: w.dir, sessionId }) : w.deps.identity,
    store: w.store,
    notifier,
    kinds: KINDS,
  });
}

const results = (n: RecordingNotifier) => n.delivered.filter((d) => d.kind === "result");

test("two owner processes on one session id: a later one starts after the first marked, so the record is delivered once", async (t) => {
  // Source: FM-03; the processed set is the cross-process dedupe.
  const w = world(t);
  const agent = await addAgent(w, "worker");
  await writeResult(w, agent, { text: "only once" });
  const a = new RecordingNotifier();
  const b = new RecordingNotifier();
  const first = watcher(w, a);
  await first.start();
  t.after(() => first.stop());
  const second = watcher(w, b);
  await second.start();
  t.after(() => second.stop());
  pollWatchers(w);
  assert.equal(results(a).length + results(b).length, 1);
  // Negative control: the next test shows the window where the mark is not yet visible.
});

// Two pi processes on the same owner session id both pass the ownerSessionId check; deliver plus
// mark runs under a per-mailbox cross-process lock, with the processed set read after the lock is
// taken. Modelled by starting the second watcher from inside the first's deliver call (the instant
// after inject, before mark). `lock` false is the negative control: no lock, same record twice.
function lockFor(w: ServiceWorld): (mailbox: string) => (() => void) | undefined {
  return (mailbox) => {
    try {
      return claimProcessLock(join(w.dir, "locks", `delivery-${basename(mailbox)}`));
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError) return undefined;
      throw error;
    }
  };
}

for (const lock of [true, false]) {
  test(`two owners on one session id inject a record ${lock ? "once" : "twice without the lock (negative control)"}`, async (t) => {
    const w = world(t);
    const agent = await addAgent(w, "worker");
    await writeResult(w, agent, { text: "only once" });
    const a = new RecordingNotifier();
    const b = new RecordingNotifier();
    const claimDelivery = lock ? lockFor(w) : undefined;
    const second = new OwnerWatcher({
      ...w.deps,
      journal: w.journal,
      store: w.store,
      notifier: b,
      kinds: KINDS,
      claimDelivery,
    });
    const first = new OwnerWatcher({
      ...w.deps,
      journal: w.journal,
      store: w.store,
      notifier: a,
      kinds: KINDS,
      claimDelivery,
    });
    const real = a.deliver.bind(a);
    let secondDone: Promise<void> | undefined;
    a.deliver = (notice: OwnerNotice) => {
      real(notice);
      // the other process drains now: A injected, has not marked yet
      secondDone ??= second.start();
    };
    await first.start();
    t.after(() => first.stop());
    t.after(() => second.stop());
    assert.ok(secondDone, "the first owner delivered, which started the second");
    await secondDone;
    assert.equal(results(a).length, 1, "the first owner injected the record");
    assert.equal(results(a).length + results(b).length, lock ? 1 : 2);
    if (lock) {
      // The second owner retries after the first marked and finds nothing left to deliver.
      await w.clock.advanceAsync(w.settings.mailbox.deliveryRetryMs);
      assert.equal(results(b).length, 0, "the retry skips the marked record");
    }
  });
}

test("two owner sessions in one scope: each delivers only its own children and the other cannot address them", async (t) => {
  // Source: R13 (a mailbox belongs to the owner session that launched it).
  const w = world(t);
  const mine = await addAgent(w, "mine");
  const theirs = await addAgent(w, "theirs", { state: { ownerSessionId: "other-owner" } });
  await writeResult(w, mine, { text: "for owner-session" });
  await writeResult(w, theirs, { text: "for other-owner" });
  const a = new RecordingNotifier();
  const b = new RecordingNotifier();
  const watchA = watcher(w, a);
  const watchB = watcher(w, b, "other-owner");
  await watchA.start();
  await watchB.start();
  t.after(() => watchA.stop());
  t.after(() => watchB.stop());
  pollWatchers(w);
  assert.deepEqual(
    results(a).map((n) => n.from),
    ["mine"],
  );
  assert.deepEqual(
    results(b).map((n) => n.from),
    ["theirs"],
  );
  const stranger = { scopeId: w.identity.scopeId, sessionId: "other-owner" };
  const refused = findOwnedAgent(w.store, stranger, "mine");
  assert.equal(refused.ok, false);
  assert.equal(refused.ok === false && refused.error.code, "not_found");
  assert.equal(
    w.store.isProcessed(mine.mailbox, "owner", results(a)[0]!.details!.recordId as string),
    true,
  );
  // Negative control: the owner of "mine" does find it with its own session id.
  assert.equal(findOwnedAgent(w.store, w.identity, "mine").ok, true);
});

test("two children claiming one mailbox from separate processes: exactly one wins, the others are refused with the claim code", async (t) => {
  // Source: R19a (a second pi in the same terminal); MAILBOX_CLAIM_OCCUPIED.
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w0 = serviceWorld();
  t.after(w0.cleanup);
  const probe = new FileMailboxStore({
    mailboxRoot: join(dir, "mailboxes"),
    peersRoot: join(dir, "peers"),
    locksDir: join(dir, "locks"),
    kinds: KINDS,
    settings: () => w0.settings,
    clock: w0.clock,
  });
  const mailbox = probe.locate("scope-session", "worker");
  const run = await race(
    dir,
    Array.from({ length: 4 }, () => ({ mode: "claim", dir, mailbox })),
  );
  t.after(() => run.finish());
  assert.deepEqual(
    run.results.map((r) => r.outcome).sort(),
    ["occupied", "occupied", "occupied", "won"],
    `got ${JSON.stringify(run.results)}`,
  );
  assert.ok(
    run.results
      .filter((r) => r.outcome === "occupied")
      .every((r) => r.detail === "MAILBOX_CLAIM_OCCUPIED"),
  );
  // Negative control: a claim from this process is refused while the winner lives.
  assert.throws(
    () => probe.claim(mailbox),
    (error: unknown) =>
      (error as { code?: string }).code === "MAILBOX_CLAIM_OCCUPIED" &&
      (error as Error).message.includes(mailbox) &&
      /wait for it to finish starting or stop that agent/.test((error as Error).message),
  );
});

test("two processes appending to one mailbox: every record lands once with a unique, gap-free sequence", async (t) => {
  // Source: FM-58 (concurrent writers), the cross-process sequence lock.
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w0 = serviceWorld();
  t.after(w0.cleanup);
  const probe = new FileMailboxStore({
    mailboxRoot: join(dir, "mailboxes"),
    peersRoot: join(dir, "peers"),
    locksDir: join(dir, "locks"),
    kinds: KINDS,
    settings: () => w0.settings,
    clock: w0.clock,
  });
  const mailbox = probe.locate("scope-session", "worker");
  const per = 15;
  const run = await race(dir, [
    { mode: "append", dir, mailbox, from: 1, count: per },
    { mode: "append", dir, mailbox, from: 1001, count: per },
    { mode: "append", dir, mailbox, from: 2001, count: per },
  ]);
  t.after(() => run.finish());
  assert.deepEqual(
    run.results.map((r) => r.outcome),
    ["appended", "appended", "appended"],
    JSON.stringify(run.results),
  );
  const listed = probe.list(mailbox, ["request"]);
  assert.equal(listed.length, per * 3);
  assert.deepEqual(
    listed.map((s) => s.seq),
    Array.from({ length: per * 3 }, (_, i) => i + 1),
  );
  assert.equal(new Set(listed.map((s) => s.record.id)).size, per * 3);
  // Negative control: a lost sequence lock would show as a repeated seq, caught by the deepEqual above;
  // the directory holds exactly one file per record.
  assert.equal(
    readdirSync(join(mailbox, "to-child")).filter((n) => n.endsWith(".json")).length,
    per * 3,
  );
});
