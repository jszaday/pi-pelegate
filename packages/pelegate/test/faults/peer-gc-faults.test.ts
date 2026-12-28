// Fault injection for peer inbox garbage collection (store/peer-gc.ts, PeerService.collectGarbage):
// clock skew in both directions, damaged and partial registration entries, one bad entry among
// good ones, and GC racing a peer that re-registers.
//
// GC reads three times: the injected clock (`olderThan`, `deadBefore`), record `createdAt` (the
// sender's clock) and filesystem mtimes (the real clock). Skew tests move the first two against
// the third. Each test names its negative control in its last comment lines.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Outcome } from "../../src/ports/services.ts";
import { recordFileName } from "../../src/kinds/naming.ts";
import { LABEL_PEER, LABEL_PEER_CWD, LABEL_PEER_NAME } from "../../src/services/peers.ts";
import type { PeerInboxCollector } from "../../src/services/peers.ts";
import { FilePeerInboxCollector } from "../../src/store/peer-gc.ts";
import {
  ALICE,
  BOB,
  inboxNames,
  peerRecord,
  peerWorld,
  setMtime,
  type PeerWorld,
} from "./support/peer-world.ts";

/** Awaits `work` while giving the fake clock's turns (the sweep sleeps one between inboxes) a chance to run. */
async function driveSweep<T>(p: PeerWorld, work: Promise<T>): Promise<T> {
  let done = false;
  const end = () => {
    done = true;
  };
  work.then(end, end);
  while (!done) await p.w.clock.advanceAsync(0);
  return work;
}

const DAY = 86_400_000;
const YEAR = 365 * DAY;
/** The fake core's id. */
const CORE = "fake-core";
const DEAD = "dddddddd-0000-4000-8000-000000000009";

function expectOk<V>(outcome: Outcome<V>): V {
  if (!outcome.ok) assert.fail(`expected ok, got ${outcome.error.code}: ${outcome.error.message}`);
  return outcome.value;
}

/** The inbox of a dead session of this core, holding one message and one processed mark, last written `ageMs` ago. */
async function deadInbox(p: PeerWorld, id: string, ageMs: number): Promise<string> {
  const inbox = p.inbox(id);
  const record = peerRecord(50, ALICE, id, p.w.clock.now());
  await p.store.append(inbox, "peerMessage", record);
  await p.store.markProcessed(inbox, "peer", record.id);
  assert.equal(p.collector.markCore(id, CORE), undefined);
  // pelegate-real-time: sets the mtime back by ageMs (0 or days); callers judge it against a 10 min grace, which a stall of seconds does not cross
  const old = Date.now() - ageMs;
  for (const path of [join(inbox, "inbox"), inbox]) setMtime(path, old);
  return inbox;
}

/** Appends `n` messages from `from` created at `createdAt`; marks the first `processed` of them. */
async function fill(
  p: PeerWorld,
  to: string,
  from: number,
  n: number,
  createdAt: number,
  processed = n,
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const record = peerRecord(from + i, ALICE, to, createdAt);
    await p.store.append(p.inbox(to), "peerMessage", record);
    if (i < processed) await p.store.markProcessed(p.inbox(to), "peer", record.id);
    ids.push(record.id);
  }
  return ids;
}

const remaining = (p: PeerWorld, id: string) =>
  p.store.list(p.inbox(id), ["peerMessage"]).map((r) => r.record.id);

// -- clock skew ---------------------------------------------------------------------------------

test("clock jumps far ahead: a live peer keeps its undelivered messages and its inbox, only processed old ones go; a dead inbox goes (control)", async (t) => {
  // Source: FM-10 family (clock skew against retention); brief: GC never reclaims a live peer.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  await alice.svc.start();
  await bob.svc.start();
  const [done, pending] = await fill(p, BOB, 1, 2, p.w.clock.now(), 1);
  await deadInbox(p, DEAD, 2 * DAY);
  p.clock.skew = 10 * YEAR;
  const report = expectOk(await driveSweep(p, alice.svc.collectGarbage()));
  assert.deepEqual(remaining(p, BOB), [pending], "the undelivered message survives");
  assert.ok(!remaining(p, BOB).includes(done!));
  assert.equal(existsSync(p.inbox(BOB)), true, "the live inbox itself survives");
  assert.deepEqual(
    report.removedInboxes,
    [DEAD],
    "control: the same sweep does remove a dead inbox",
  );
  assert.equal(report.removedMessages, 1);
});

test("clock jumps backwards: nothing is reclaimed, and the next sweep with the right clock reclaims it all", async (t) => {
  // Source: clock going backwards (NTP step, VM resume).
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  await alice.svc.start();
  await bob.svc.start();
  await fill(p, BOB, 1, 2, p.w.clock.now() - 2 * YEAR); // processed and a year past retention
  await deadInbox(p, DEAD, 2 * DAY);
  p.clock.skew = -5 * YEAR;
  const during = expectOk(await driveSweep(p, alice.svc.collectGarbage()));
  assert.deepEqual(during.removedInboxes, []);
  assert.equal(during.removedMessages, 0);
  assert.equal(remaining(p, BOB).length, 2);
  assert.ok(existsSync(p.inbox(DEAD)));
  // Negative control and no wedge: with the clock corrected the same state is collected.
  p.clock.skew = 0;
  const after = expectOk(await driveSweep(p, alice.svc.collectGarbage()));
  assert.deepEqual(after.removedInboxes, [DEAD]);
  assert.equal(after.removedMessages, 2);
});

test("sweeps keep running after the clock went backwards and forwards: the periodic timer never wedges", async (t) => {
  // Source: brief (GC never wedges permanently); gcRunning must reset on every path.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  await alice.svc.start();
  await p.w.clock.advanceAsync(0);
  const dead = await deadInbox(p, DEAD, 2 * DAY);
  p.clock.skew = -3 * YEAR;
  await p.w.clock.advanceAsync(p.settings.mailbox.gcIntervalMs);
  assert.ok(existsSync(dead), "kept while the clock reads the past");
  p.clock.skew = 0;
  await p.w.clock.advanceAsync(p.settings.mailbox.gcIntervalMs);
  assert.equal(existsSync(dead), false, "collected by the next timer tick");
  // Negative control: the first half shows the same timer tick leaves it in place under skew.
});

test("a sender clock ahead of the receiver: its processed message waits until the receiver's clock passes retention, other messages are still trimmed", async (t) => {
  // Source: createdAt is the sender's clock (peers.ts message()).
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  await alice.svc.start();
  await bob.svc.start();
  const now = p.w.clock.now();
  const [old, ahead] = [
    (await fill(p, BOB, 1, 1, now - 2 * YEAR))[0]!,
    (await fill(p, BOB, 2, 1, now + DAY))[0]!,
  ];
  expectOk(await driveSweep(p, alice.svc.collectGarbage()));
  assert.deepEqual(remaining(p, BOB), [ahead], "future-dated message kept, old one trimmed");
  assert.ok(!remaining(p, BOB).includes(old), "the old processed message was trimmed");
  p.clock.skew = DAY + p.settings.mailbox.retentionMs - 1000;
  expectOk(await driveSweep(p, alice.svc.collectGarbage()));
  assert.deepEqual(
    remaining(p, BOB),
    [ahead],
    "still kept just before the receiver's clock passes it",
  );
  p.clock.skew = DAY + p.settings.mailbox.retentionMs + 1000;
  expectOk(await driveSweep(p, alice.svc.collectGarbage()));
  assert.deepEqual(remaining(p, BOB), [], "reclaimed once the receiver's clock passes it");
  // Negative control: if the sweep trims nothing, the first assertion fails (checked in a
  // throwaway copy with trimLive made a no-op); the middle sweep is the control for the last one.
});

test("a processed message dated absurdly far in the future is eventually reclaimed", async (t) => {
  // Negative control: the +1 day sender above stays within peers.futureTimestampToleranceMs and is
  // kept; only a createdAt past the tolerance is ignored.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  await alice.svc.start();
  await fill(p, ALICE, 1, 1, Number.MAX_SAFE_INTEGER);
  p.clock.skew = 50 * YEAR;
  expectOk(await driveSweep(p, alice.svc.collectGarbage()));
  assert.deepEqual(remaining(p, ALICE), []);
});

test("a dead inbox with an mtime slightly in the future is kept, then collected once the clock passes it plus the grace", async (t) => {
  // Source: filesystem mtime from a machine clock that was ahead (shared home, restored backup).
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  await alice.svc.start();
  const inbox = await deadInbox(p, DEAD, 0);
  for (const path of [join(inbox, "inbox"), inbox]) setMtime(path, Date.now() + DAY);
  assert.deepEqual(expectOk(await driveSweep(p, alice.svc.collectGarbage())).removedInboxes, []);
  p.clock.skew = 2 * DAY + p.settings.peers.deadInboxGraceMs;
  assert.deepEqual(expectOk(await driveSweep(p, alice.svc.collectGarbage())).removedInboxes, [
    DEAD,
  ]);
  // Negative control: the second sweep, with the clock past the mtime, removes it.
});

test("a dead inbox with an mtime decades in the future is eventually reclaimed", async (t) => {
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  await alice.svc.start();
  const inbox = await deadInbox(p, DEAD, 0);
  for (const path of [join(inbox, "inbox"), inbox]) setMtime(path, Date.now() + 30 * YEAR);
  p.clock.skew = 2 * p.settings.peers.deadInboxGraceMs;
  assert.deepEqual(expectOk(await driveSweep(p, alice.svc.collectGarbage())).removedInboxes, [
    DEAD,
  ]);
  // Negative control: the slightly-future test above keeps its inbox; and a far-future directory
  // mtime does not hide a genuinely recent write, which still protects the inbox.
});

test("a dead inbox with a far-future directory mtime but a recent write is still protected by the grace", async (t) => {
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  await alice.svc.start();
  const inbox = await deadInbox(p, DEAD, 0);
  setMtime(inbox, Date.now() + 30 * YEAR);
  assert.deepEqual(expectOk(await driveSweep(p, alice.svc.collectGarbage())).removedInboxes, []);
  assert.ok(existsSync(inbox));
});

// -- liveness: never reclaim a live peer ------------------------------------------------------

test("hc listing fails while the clock is far ahead: the sweep fails closed and removes nothing", async (t) => {
  // Source: PeerService.collectGarbage; fail closed when liveness is unknown.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  await alice.svc.start();
  await bob.svc.start();
  await p.w.clock.advanceAsync(0); // the start-up sweeps finish before the scenario
  await fill(p, BOB, 1, 1, 1, 0);
  const dead = await deadInbox(p, DEAD, 2 * DAY);
  p.clock.skew = 10 * YEAR;
  p.w.hc.failOnce("terminal.list", { kind: "connect", message: "hc is not running" });
  const outcome = await driveSweep(p, alice.svc.collectGarbage());
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.error.code, "hc_unavailable");
    assert.match(outcome.error.action, /hc server start/);
  }
  assert.ok(existsSync(dead));
  assert.equal(remaining(p, BOB).length, 1);
  // Negative control: the next sweep, with hc back, collects the dead inbox.
  assert.deepEqual(expectOk(await driveSweep(p, alice.svc.collectGarbage())).removedInboxes, [
    DEAD,
  ]);
});

test("the sweeping session never collects its own inbox even when its label could not be set", async (t) => {
  // Source: peer-gc.ts decision 'a session never removes its own inbox'; label failure retry.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  p.w.hc.failAlways("terminal.label", { kind: "connect", message: "hc is not running" });
  await alice.svc.start();
  const own = await deadInbox(p, ALICE, 5 * DAY);
  p.w.hc.clearFailures("terminal.label");
  p.clock.skew = 10 * YEAR;
  const report = expectOk(await driveSweep(p, alice.svc.collectGarbage()));
  assert.ok(existsSync(own), "own inbox kept");
  assert.deepEqual(report.removedInboxes, []);
  // Negative control: the same inbox under another id is removed.
  const other = await deadInbox(p, DEAD, 5 * DAY);
  assert.deepEqual(expectOk(await driveSweep(p, alice.svc.collectGarbage())).removedInboxes, [
    DEAD,
  ]);
  assert.equal(existsSync(other), false);
});

// -- damaged and partial registration entries ---------------------------------------------------

function collector(p: PeerWorld): FilePeerInboxCollector {
  return p.collector;
}

const sweepAll = (p: PeerWorld, live: string[] = []) =>
  collector(p).collect({
    liveSessionIds: new Set(live),
    coreId: CORE,
    olderThan: Number.MAX_SAFE_INTEGER,
    deadBefore: Number.MAX_SAFE_INTEGER,
  });

test("partial registrations of dead sessions are removed without being read: truncated state, a file where the inbox directory belongs, an empty directory", (t) => {
  // Source: FM-12 (partial state after a crash during registration).
  const p = peerWorld(t);
  const a = "aaaaaaaa-0000-4000-8000-0000000000a1";
  const b = "aaaaaaaa-0000-4000-8000-0000000000a2";
  const c = "aaaaaaaa-0000-4000-8000-0000000000a3";
  mkdirSync(p.inbox(a), { recursive: true });
  writeFileSync(join(p.inbox(a), "processed-peer.json"), '{"version":1,"ids":["00');
  mkdirSync(p.inbox(b), { recursive: true });
  writeFileSync(join(p.inbox(b), "inbox"), "not a directory");
  mkdirSync(p.inbox(c), { recursive: true });
  const report = sweepAll(p);
  assert.deepEqual(report.removedInboxes.sort(), [a, b, c]);
  assert.deepEqual(report.issues, []);
  for (const id of [a, b, c]) assert.equal(existsSync(p.inbox(id)), false);
  // Negative control: the same entries named as live sessions are left alone.
  mkdirSync(p.inbox(a), { recursive: true });
  assert.deepEqual(sweepAll(p, [a]).removedInboxes, []);
  assert.ok(existsSync(p.inbox(a)));
});

test("a damaged entry never blocks the rest of the sweep: a misnamed directory, an unreadable live inbox and a plain file are reported or skipped while dead inboxes still go", async (t) => {
  // Source: brief (never wedges); per-entry try/catch in FilePeerInboxCollector.collect.
  const p = peerWorld(t);
  const live = "bbbbbbbb-0000-4000-8000-0000000000b1";
  mkdirSync(join(p.peersRoot, "bad name"), { recursive: true }); // peerInbox() refuses it
  writeFileSync(join(p.peersRoot, "stray-file"), "debris");
  await p.store.append(p.inbox(live), "peerMessage", peerRecord(1, ALICE, live, 1));
  writeFileSync(
    join(p.inbox(live), "inbox", `000000000002-peer-message-${peerRecord(2, ALICE, live).id}.json`),
    "",
  );
  const dead = "zzzzzzzz-0000-4000-8000-0000000000b2"; // sorts after the damaged entries
  mkdirSync(p.inbox(dead), { recursive: true });
  const report = sweepAll(p, [live]);
  assert.deepEqual(report.removedInboxes, [dead]);
  assert.equal(report.issues.length, 2);
  assert.ok(
    report.issues.some((i) => i.includes("bad name") && /by hand/.test(i)),
    "names the entry, says what to do",
  );
  assert.ok(
    report.issues.some(
      (i) => i.includes("000000000002-peer-message") && /delete that file/.test(i),
    ),
    "names the unreadable message and the action",
  );
  assert.ok(existsSync(join(p.peersRoot, "stray-file")), "debris is left to the store sweep");
  assert.equal(existsSync(join(p.peersRoot, "bad name")), true, "never guessed at");
  // Negative control: once the unreadable record is deleted, the live inbox trims normally.
  rmSync(
    join(p.inbox(live), "inbox", `000000000002-peer-message-${peerRecord(2, ALICE, live).id}.json`),
  );
  await p.store.markProcessed(p.inbox(live), "peer", peerRecord(1, ALICE, live).id);
  assert.equal(sweepAll(p, [live]).removedMessages, 1);
});

test("an unreadable live inbox holds back trimming of its other processed messages, is reported on every sweep, and recovers when the file is removed", async (t) => {
  // Source: peer-gc.ts #trimLive; list() is all-or-nothing per inbox.
  const p = peerWorld(t);
  const live = "bbbbbbbb-0000-4000-8000-0000000000b1";
  await fill(p, live, 1, 2, 1);
  const bad = join(
    p.inbox(live),
    "inbox",
    `000000000003-peer-message-${peerRecord(3, ALICE, live).id}.json`,
  );
  writeFileSync(bad, '{"version":1');
  for (let i = 0; i < 2; i++) {
    const report = sweepAll(p, [live]);
    assert.equal(report.removedMessages, 0);
    assert.equal(report.issues.length, 1, "reported again, not silently dropped");
    assert.ok(report.issues[0]!.includes(bad.split("/").at(-1)!));
  }
  rmSync(bad);
  const fixed = sweepAll(p, [live]);
  assert.equal(fixed.removedMessages, 2);
  assert.deepEqual(fixed.issues, []);
  // Negative control: the cleared inbox trims (second half); the damaged one did not (first half).
});

test("an inbox the sweep cannot delete from is reported with its path and does not stop later entries", (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores the file mode this relies on");
  // Source: FM-12 (permissions); EACCES inside store.delete / remove.
  const p = peerWorld(t);
  const stuck = "aaaaaaaa-0000-4000-8000-0000000000c1"; // sorts first
  mkdirSync(p.inbox(stuck), { recursive: true });
  mkdirSync(join(p.inbox(stuck), "inbox"));
  writeFileSync(join(p.inbox(stuck), "inbox", "x"), "x");
  chmodSync(join(p.inbox(stuck), "inbox"), 0o500); // contents cannot be unlinked
  // t.after hooks run in registration order and the world's cleanup was registered first, so the
  // permission is restored in a finally, before any hook, or a failure would leak the temp dir.
  try {
    const later = "zzzzzzzz-0000-4000-8000-0000000000c2";
    mkdirSync(p.inbox(later), { recursive: true });
    const report = sweepAll(p);
    assert.ok(report.removedInboxes.includes(later), "the later dead inbox is still removed");
    assert.ok(
      report.issues.some((i) => i.includes(p.inbox(stuck)) && /by hand/.test(i)),
      JSON.stringify(report),
    );
  } finally {
    chmodSync(join(p.inbox(stuck), "inbox"), 0o700);
  }
  // Negative control: with the permission restored the stuck inbox goes too.
  assert.deepEqual(sweepAll(p).removedInboxes, [stuck]);
});

test("a collector that throws once does not stop the periodic sweep", async (t) => {
  // Source: PeerServiceImpl.#sweep finally { gcRunning = false }; brief (never wedges).
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  let calls = 0;
  const flaky: PeerInboxCollector = {
    markCore: (sessionId, coreId) => p.collector.markCore(sessionId, coreId),
    unmarkCore: (sessionId) => p.collector.unmarkCore(sessionId),
    collect: (input) => {
      calls += 1;
      if (calls === 1) throw new Error("EIO: i/o error, scandir");
      return p.collector.collect(input);
    },
    collectBatches: (input) => {
      calls += 1;
      if (calls === 1) throw new Error("EIO: i/o error, scandir");
      return p.collector.collectBatches(input);
    },
  };
  const svc = p.restart(alice, undefined, flaky);
  await svc.start();
  await p.w.clock.advanceAsync(0);
  assert.equal(calls, 1);
  assert.ok(p.w.logger.at("error").length > 0, "the failure is logged, not swallowed");
  const dead = await deadInbox(p, DEAD, 2 * DAY);
  await p.w.clock.advanceAsync(p.settings.mailbox.gcIntervalMs);
  assert.equal(calls, 2);
  assert.equal(existsSync(dead), false, "the next tick swept normally");
  // Negative control: the first (throwing) sweep removed nothing.
});

// -- GC racing a peer that re-registers -------------------------------------------------------

test("GC collects a stopped peer's inbox and the same session re-registers: it gets a clean inbox and its first message is delivered once", async (t) => {
  // Source: herdsman lost/resume lifecycle; session id survives a pi resume.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  await alice.svc.start();
  await bob.svc.start();
  await p.w.clock.advanceAsync(0); // Bob's start-up sweep marks his inbox with this core
  const [id] = await fill(p, BOB, 900, 1, p.w.clock.now(), 1);
  await bob.svc.stop();
  for (const path of [join(p.inbox(BOB), "inbox"), p.inbox(BOB)])
    setMtime(path, Date.now() - 2 * DAY);
  assert.deepEqual(expectOk(await driveSweep(p, alice.svc.collectGarbage())).removedInboxes, [BOB]);

  const resumed = p.restart(bob);
  await resumed.start();
  expectOk(await alice.svc.message({ peer: BOB, message: "welcome back" }));
  p.poll();
  assert.equal(bob.notifier.delivered.length, 1, "exactly the new message");
  assert.match(bob.notifier.delivered[0]!.content, /welcome back/);
  assert.notEqual(bob.notifier.delivered[0]!.details?.recordId, id);
  // Negative control: an inbox whose peer re-registered before the sweep is not collected.
  expectOk(await driveSweep(p, alice.svc.collectGarbage()));
  assert.equal(existsSync(p.inbox(BOB)), true);
});

test("GC with a stale live list: a message written to a just re-registered peer is protected by the write grace, and only a cutoff past its mtime removes it", async (t) => {
  // Source: peer-gc.ts decision on the dead-inbox grace; GC runs on an hc listing taken earlier.
  const p = peerWorld(t);
  await fill(p, BOB, 1, 1, 1, 0); // written just now to a peer the stale list does not know
  p.collector.markCore(BOB, CORE);
  const report = p.collector.collect({
    liveSessionIds: new Set(),
    coreId: CORE,
    olderThan: Date.now() - 1,
    // pelegate-real-time: the inbox was written just before; only a stall longer than the 10 min grace, far past the test timeout, would let it be removed
    deadBefore: Date.now() - p.settings.peers.deadInboxGraceMs,
  });
  assert.deepEqual(report.removedInboxes, []);
  assert.equal(remaining(p, BOB).length, 1);
  // Negative control: a cutoff past the write time removes it.
  const forced = p.collector.collect({
    liveSessionIds: new Set(),
    coreId: CORE,
    olderThan: 0,
    deadBefore: Date.now() + 1000,
  });
  assert.deepEqual(forced.removedInboxes, [BOB]);
});

test("GC removal racing a sender that just re-registered the peer: a message appended between the dead check and the delete survives", async (t) => {
  const p = peerWorld(t);
  const id = await deadInbox(p, DEAD, 2 * DAY);
  const late = peerRecord(77, ALICE, DEAD, Date.now());
  const racing = new FilePeerInboxCollector({
    peersRoot: p.peersRoot,
    dataRoot: p.w.dir,
    settings: () => p.settings,
    store: new Proxy(p.store, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop === "remove")
          return (box: string, stillDead?: () => boolean) => {
            // The re-registered peer's first message, written as `append` would write it: the
            // store's own append is asynchronous, but `remove` must stay synchronous.
            writeFileSync(
              join(box, "inbox", recordFileName("peer-message", 2, late.id)),
              JSON.stringify(late),
            );
            return target.remove(box, stillDead);
          };
        return typeof value === "function"
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value;
      },
    }),
  });
  const report = racing.collect({
    liveSessionIds: new Set(),
    coreId: CORE,
    olderThan: 0,
    // pelegate-real-time: the inbox is 2 days old and the late message is newer than this cutoff; a stall after this reading changes neither
    deadBefore: Date.now() - p.settings.peers.deadInboxGraceMs,
  });
  assert.ok(
    existsSync(id) && inboxNames(id).some((n) => n.includes(late.id)),
    "the late message is kept",
  );
  assert.deepEqual(report.removedInboxes, [], "a vetoed removal is not reported as removed");
});

test("a peer whose labels were cleared behind its back is listed again at the next sweep", async (t) => {
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  await alice.svc.start();
  await bob.svc.start();
  // An empty value removes a label key (port contract, fake-hc and the real client alike).
  await p.w.hc.label(bob.terminal!, {
    [LABEL_PEER]: "",
    [LABEL_PEER_NAME]: "",
    [LABEL_PEER_CWD]: "",
  });
  // Negative control: before the sweep the cleared peer is not listed.
  assert.deepEqual(expectOk(await alice.svc.list()).peers, []);
  await p.w.clock.advanceAsync(p.settings.mailbox.gcIntervalMs);
  assert.deepEqual(
    expectOk(await alice.svc.list()).peers.map((x) => x.sessionId),
    [BOB],
  );
});
