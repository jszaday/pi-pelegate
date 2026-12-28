import assert from "node:assert/strict";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { KINDS } from "../kinds/registry.ts";
import type { PeerMessageRecord } from "../ports/records.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { FileMailboxStore } from "./mailbox.ts";
import { FilePeerInboxCollector, PEER_CORE_FILE } from "./peer-gc.ts";

const LIVE = "aaaaaaaa-0000-4000-8000-000000000001";
const DEAD = "bbbbbbbb-0000-4000-8000-000000000002";
const FAR_FUTURE = Number.MAX_SAFE_INTEGER;

function workspace(t: { after(fn: () => unknown): void }, peersRoot?: (data: string) => string) {
  const base = mkdtempSync(join(tmpdir(), "pelegate-peer-gc-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const data = join(base, "pelegate");
  mkdirSync(data);
  const peers = peersRoot ? peersRoot(data) : join(data, "peers");
  const settings = settingsWith();
  const clock = new FakeClock(1700000000000);
  const store = new FileMailboxStore({
    mailboxRoot: join(data, "mailboxes"),
    peersRoot: peers,
    locksDir: join(data, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock,
  });
  const collector = new FilePeerInboxCollector({
    peersRoot: peers,
    dataRoot: data,
    store,
    settings: () => settings,
  });
  return { base, data, peers, store, collector };
}

/** The hc core that sweeps, and that `markCore` records for a session it can judge. */
const CORE = "core-a";

const seq = (id: string): number => Number(id.slice(-12));

const record = (n: number, to: string, createdAt: number): PeerMessageRecord => ({
  version: 1,
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  runId: "sender",
  ownerSessionId: "sender",
  scopeId: "sender",
  label: "sender",
  createdAt,
  kind: "peerMessage",
  fromSessionId: "sender",
  fromName: "sender",
  fromCwd: "/work",
  toSessionId: to,
  text: `message ${n}`,
});

test("peer GC: a peers root that is a symlink is refused and nothing is removed", (t) => {
  const ws = workspace(t, (data) => join(data, "peers"));
  const elsewhere = join(ws.base, "elsewhere");
  mkdirSync(join(elsewhere, DEAD), { recursive: true });
  writeFileSync(join(elsewhere, DEAD, "keep.txt"), "x");
  symlinkSync(elsewhere, ws.peers);
  const report = ws.collector.collect({
    liveSessionIds: new Set(),
    coreId: CORE,
    olderThan: FAR_FUTURE,
    deadBefore: FAR_FUTURE,
  });
  assert.deepEqual(report.removedInboxes, []);
  assert.match(report.issues[0]!, /link or lies outside the pelegate data directory/);
  assert.ok(existsSync(join(elsewhere, DEAD, "keep.txt")));
});

test("peer GC: a peers root outside the data root is refused", (t) => {
  const ws = workspace(t, (data) => join(data, "..", "outside-peers"));
  mkdirSync(join(ws.peers, DEAD), { recursive: true });
  const report = ws.collector.collect({
    liveSessionIds: new Set(),
    coreId: CORE,
    olderThan: FAR_FUTURE,
    deadBefore: FAR_FUTURE,
  });
  assert.deepEqual(report.removedInboxes, []);
  assert.equal(report.issues.length, 1);
  assert.ok(existsSync(join(ws.peers, DEAD)));
});

test("peer GC: trims processed old messages of live inboxes, removes dead ones, skips links", async (t) => {
  const ws = workspace(t);
  const live = ws.store.peerInbox(LIVE);
  await ws.store.append(live, "peerMessage", record(1, LIVE, 100));
  await ws.store.append(live, "peerMessage", record(2, LIVE, 100));
  await ws.store.append(live, "peerMessage", record(3, LIVE, 900));
  await ws.store.markProcessed(live, "peer", record(1, LIVE, 0).id);
  await ws.store.markProcessed(live, "peer", record(3, LIVE, 0).id);
  await ws.store.append(ws.store.peerInbox(DEAD), "peerMessage", record(4, DEAD, 100));
  assert.equal(ws.collector.markCore(DEAD, CORE), undefined);
  const target = join(ws.base, "target");
  mkdirSync(target);
  writeFileSync(join(target, "keep.txt"), "x");
  symlinkSync(target, join(ws.peers, "cccccccc-0000-4000-8000-000000000003"));

  const report = ws.collector.collect({
    liveSessionIds: new Set([LIVE]),
    coreId: CORE,
    olderThan: 500,
    deadBefore: FAR_FUTURE,
  });
  assert.deepEqual(report.removedInboxes, [DEAD]);
  assert.equal(report.removedMessages, 1, "only the processed message older than the cutoff");
  assert.deepEqual(
    ws.store.list(live, ["peerMessage"]).map((r) => r.record.text),
    ["message 2", "message 3"],
  );
  assert.equal(report.issues.length, 1);
  assert.match(report.issues[0]!, /symbolic link/);
  assert.ok(existsSync(join(target, "keep.txt")));
  assert.equal(existsSync(ws.store.peerInbox(DEAD)), false);
});

test("peer GC: negative control, a dead inbox newer than deadBefore is kept", async (t) => {
  const ws = workspace(t);
  await ws.store.append(ws.store.peerInbox(DEAD), "peerMessage", record(4, DEAD, 100));
  assert.equal(ws.collector.markCore(DEAD, CORE), undefined);
  const report = ws.collector.collect({
    liveSessionIds: new Set(),
    coreId: CORE,
    olderThan: 0,
    deadBefore: 0,
  });
  assert.deepEqual(report.removedInboxes, []);
  assert.ok(existsSync(ws.store.peerInbox(DEAD)));
});

test("peer GC: a missing peers root is an empty report", (t) => {
  const ws = workspace(t);
  assert.deepEqual(
    ws.collector.collect({
      liveSessionIds: new Set(),
      coreId: CORE,
      olderThan: 0,
      deadBefore: 0,
    }),
    { removedInboxes: [], removedMessages: 0, issues: [] },
  );
});

// -- removals: no fsync, bounded batches (#170) -------------------------------------------------

const deadId = (n: number) => `dddddddd-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function deadInboxes(ws: ReturnType<typeof workspace>, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    await ws.store.append(
      ws.store.peerInbox(deadId(n)),
      "peerMessage",
      record(n + 1, deadId(n), 100),
    );
    ws.collector.markCore(deadId(n), CORE);
    ids.push(deadId(n));
  }
  return ids;
}

function countFsyncs(t: test.TestContext) {
  let count = 0;
  const original = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    count += 1;
    original(fd);
  });
  syncBuiltinESMExports();
  return () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    return count;
  };
}

const sweepAll = {
  liveSessionIds: new Set<string>(),
  coreId: CORE,
  olderThan: 0,
  deadBefore: FAR_FUTURE,
};

test("peer GC (#170): the dead-check sequence locks stay durable (they share their path with append)", async (t) => {
  const ws = workspace(t);
  const ids = await deadInboxes(ws, 4);
  const stop = countFsyncs(t);
  const report = ws.collector.collect(sweepAll);
  assert.ok(stop() >= ids.length, "each removal publishes durable locks; none is skipped");
  assert.deepEqual([...report.removedInboxes].sort(), ids);
});

test("peer GC (#170): collectBatches yields before every inbox after the first and reports like collect", async (t) => {
  const ws = workspace(t);
  const ids = await deadInboxes(ws, 7);
  const sweep = ws.collector.collectBatches(sweepAll);
  let yields = 0;
  for (let step = sweep.next(); ; step = sweep.next()) {
    if (step.done) {
      assert.deepEqual([...step.value.removedInboxes].sort(), ids);
      break;
    }
    yields += 1;
  }
  assert.equal(yields, 6, "7 inboxes yield before each one after the first");
});

test("peer GC (#204): collectBatches yields between inboxes that need no removal", async (t) => {
  const ws = workspace(t);
  const live = Array.from(
    { length: 7 },
    (_, n) => `aaaaaaaa-0000-4000-8000-${String(n + 10).padStart(12, "0")}`,
  );
  for (const id of live)
    await ws.store.append(ws.store.peerInbox(id), "peerMessage", record(seq(id), id, Date.now()));
  const sweep = ws.collector.collectBatches({ ...sweepAll, liveSessionIds: new Set(live) });
  let yields = 0;
  for (let step = sweep.next(); ; step = sweep.next()) {
    if (step.done) {
      assert.deepEqual(step.value.removedInboxes, []);
      assert.equal(step.value.removedMessages, 0);
      break;
    }
    yields += 1;
  }
  assert.equal(yields, 6, "7 inboxes visited yield before each one after the first");
  // Negative control: a single inbox does not yield.
  const single = workspace(t);
  const [only] = live;
  await single.store.append(
    single.store.peerInbox(only!),
    "peerMessage",
    record(seq(only!), only!, Date.now()),
  );
  const one = single.collector.collectBatches({ ...sweepAll, liveSessionIds: new Set([only!]) });
  assert.equal(one.next().done, true);
});

test("peer GC (#170): an inbox written to during a yield is kept, and the others go", async (t) => {
  const ws = workspace(t);
  const ids = await deadInboxes(ws, 3);
  const aged = (Date.now() - 86_400_000) / 1000;
  for (const id of ids) {
    const inbox = ws.store.peerInbox(id);
    for (const entry of readdirSync(inbox, { withFileTypes: true }))
      if (entry.isDirectory()) utimesSync(join(inbox, entry.name), aged, aged);
    utimesSync(inbox, aged, aged);
  }
  const sweep = ws.collector.collectBatches({ ...sweepAll, deadBefore: Date.now() - 3_600_000 });
  assert.equal(sweep.next().done, false, "yielded before the second inbox");
  const [racing] = ids.filter((id) => existsSync(ws.store.peerInbox(id)));
  await ws.store.append(
    ws.store.peerInbox(racing!),
    "peerMessage",
    record(99, racing!, Date.now()),
  );
  let step = sweep.next();
  while (!step.done) step = sweep.next(); // every inbox gets a turn, so it yields again
  assert.equal(existsSync(ws.store.peerInbox(racing!)), true, "the written inbox survives");
  assert.deepEqual(
    [...step.value!.removedInboxes].sort(),
    ids.filter((id) => id !== racing),
  );
});

// -- inboxes of other hc cores (#379) ------------------------------------------------------------

/** Ages everything the sweep reads the mtime of. */
function age(inbox: string, ms: number): void {
  // pelegate-real-time: backdates the inbox's mtime by hours against cutoffs an hour or more away; a stall only makes it older, on the same side of each cutoff
  const at = (Date.now() - ms) / 1000;
  for (const path of [join(inbox, "inbox"), inbox]) utimesSync(path, at, at);
}

const HOUR = 3_600_000;
/** Grace of an hour, retention of ten. */
const cutoffs = () => ({
  liveSessionIds: new Set<string>(),
  coreId: CORE,
  olderThan: Date.now() - 10 * HOUR,
  deadBefore: Date.now() - HOUR,
});

for (const [what, mark] of [
  ["another core's", (ws, inbox) => void ws.collector.markCore(basename(inbox), "core-b")],
  ["an unmarked", () => {}],
  ["an unreadably marked", (_ws, inbox) => writeFileSync(join(inbox, PEER_CORE_FILE), "{")],
] satisfies [string, (ws: ReturnType<typeof workspace>, inbox: string) => void][])
  test(`peer GC (#379): ${what} inbox outlives the grace and goes at retention`, async (t) => {
    const ws = workspace(t);
    const inbox = ws.store.peerInbox(DEAD);
    const own = ws.store.peerInbox(LIVE);
    for (const [id, box] of [
      [DEAD, inbox],
      [LIVE, own],
    ] as const)
      await ws.store.append(box, "peerMessage", record(4, id, 100));
    mark(ws, inbox);
    ws.collector.markCore(LIVE, CORE);
    for (const box of [inbox, own]) age(box, 2 * HOUR);
    // Control: an inbox of the sweeping core, just as old, goes in the same sweep.
    assert.deepEqual(ws.collector.collect(cutoffs()).removedInboxes, [LIVE]);
    assert.equal(ws.store.list(inbox, ["peerMessage"]).length, 1, "the message is still there");
    age(inbox, 11 * HOUR);
    assert.deepEqual(ws.collector.collect(cutoffs()).removedInboxes, [DEAD]);
  });

test("peer GC (#379): a grace longer than retention also holds for another core's inbox", async (t) => {
  const ws = workspace(t);
  const inbox = ws.store.peerInbox(DEAD);
  await ws.store.append(inbox, "peerMessage", record(4, DEAD, 100));
  ws.collector.markCore(DEAD, "core-b");
  age(inbox, 11 * HOUR);
  const patient = { ...cutoffs(), deadBefore: Date.now() - 20 * HOUR };
  assert.deepEqual(ws.collector.collect(patient).removedInboxes, []);
  assert.deepEqual(ws.collector.collect(cutoffs()).removedInboxes, [DEAD]);
});

test("peer GC (#379): an inbox marked for another core between the check and the delete is kept", async (t) => {
  const ws = workspace(t);
  const inbox = ws.store.peerInbox(DEAD);
  await ws.store.append(inbox, "peerMessage", record(4, DEAD, 100));
  ws.collector.markCore(DEAD, CORE);
  age(inbox, 2 * HOUR);
  const remove = ws.store.remove.bind(ws.store);
  t.mock.method(ws.store, "remove", (box: string, stillDead?: () => boolean) => {
    ws.collector.markCore(DEAD, "core-b");
    age(inbox, 2 * HOUR); // so that only the recorded core can keep it
    return remove(box, stillDead);
  });
  assert.deepEqual(ws.collector.collect(cutoffs()).removedInboxes, []);
  assert.equal(ws.store.list(inbox, ["peerMessage"]).length, 1);
});

test("unmarkCore (#379): removes the record, creates no inbox and never reaches through a link", (t) => {
  const ws = workspace(t);
  const inbox = ws.store.peerInbox(LIVE);
  assert.equal(ws.collector.unmarkCore(LIVE), undefined);
  assert.equal(existsSync(inbox), false);
  ws.collector.markCore(LIVE, CORE);
  assert.equal(ws.collector.unmarkCore(LIVE), undefined);
  assert.equal(existsSync(join(inbox, PEER_CORE_FILE)), false);
  assert.ok(existsSync(inbox));

  const target = join(ws.base, "target");
  mkdirSync(target);
  writeFileSync(join(target, PEER_CORE_FILE), "{}");
  symlinkSync(target, ws.store.peerInbox(DEAD));
  assert.equal(ws.collector.unmarkCore(DEAD), undefined);
  assert.ok(existsSync(join(target, PEER_CORE_FILE)));
});

test("markCore (#379): creates the inbox, replaces an older id, and never writes through a link", (t) => {
  const ws = workspace(t);
  const inbox = ws.store.peerInbox(LIVE);
  for (const core of [CORE, "core-b"]) {
    assert.equal(ws.collector.markCore(LIVE, core), undefined);
    assert.deepEqual(JSON.parse(readFileSync(join(inbox, PEER_CORE_FILE), "utf8")), {
      version: 1,
      coreId: core,
    });
  }
  const target = join(ws.base, "target");
  mkdirSync(target);
  symlinkSync(target, ws.store.peerInbox(DEAD));
  ws.collector.markCore(DEAD, CORE);
  assert.deepEqual(readdirSync(target), []);

  const linked = workspace(t);
  const elsewhere = join(linked.base, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, linked.peers);
  assert.match(linked.collector.markCore(LIVE, CORE)!, /link or lies outside/);
  assert.deepEqual(readdirSync(elsewhere), []);
});
