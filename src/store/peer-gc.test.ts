import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { peerMessage } from "../kinds/peer-message.ts";
import { KINDS } from "../kinds/registry.ts";
import type { PeerMessageRecord } from "../ports/records.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { FileMailboxStore } from "./mailbox.ts";
import { FilePeerInboxCollector } from "./peer-gc.ts";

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
    kinds: [...KINDS, peerMessage],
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
    olderThan: FAR_FUTURE,
    deadBefore: FAR_FUTURE,
  });
  assert.deepEqual(report.removedInboxes, []);
  assert.equal(report.issues.length, 1);
  assert.ok(existsSync(join(ws.peers, DEAD)));
});

test("peer GC: trims processed old messages of live inboxes, removes dead ones, skips links", (t) => {
  const ws = workspace(t);
  const live = ws.store.peerInbox(LIVE);
  ws.store.append(live, "peerMessage", record(1, LIVE, 100));
  ws.store.append(live, "peerMessage", record(2, LIVE, 100));
  ws.store.append(live, "peerMessage", record(3, LIVE, 900));
  ws.store.markProcessed(live, "peer", record(1, LIVE, 0).id);
  ws.store.markProcessed(live, "peer", record(3, LIVE, 0).id);
  ws.store.append(ws.store.peerInbox(DEAD), "peerMessage", record(4, DEAD, 100));
  const target = join(ws.base, "target");
  mkdirSync(target);
  writeFileSync(join(target, "keep.txt"), "x");
  symlinkSync(target, join(ws.peers, "cccccccc-0000-4000-8000-000000000003"));

  const report = ws.collector.collect({
    liveSessionIds: new Set([LIVE]),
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

test("peer GC: negative control, a dead inbox newer than deadBefore is kept", (t) => {
  const ws = workspace(t);
  ws.store.append(ws.store.peerInbox(DEAD), "peerMessage", record(4, DEAD, 100));
  const report = ws.collector.collect({
    liveSessionIds: new Set(),
    olderThan: 0,
    deadBefore: 0,
  });
  assert.deepEqual(report.removedInboxes, []);
  assert.ok(existsSync(ws.store.peerInbox(DEAD)));
});

test("peer GC: a missing peers root is an empty report", (t) => {
  const ws = workspace(t);
  assert.deepEqual(
    ws.collector.collect({ liveSessionIds: new Set(), olderThan: 0, deadBefore: 0 }),
    { removedInboxes: [], removedMessages: 0, issues: [] },
  );
});
