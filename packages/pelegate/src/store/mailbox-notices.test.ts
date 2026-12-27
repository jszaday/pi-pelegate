// The notice hook of FileMailboxStore (#254): every write method reports exactly one change to
// the optional sink, after the durable step and after the store released its locks, and a sink that
// throws cannot fail a write. Peer inboxes are never reported.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { KINDS } from "../kinds/registry.ts";
import type { MailboxChange, MailboxChangeSink } from "../ports/store.ts";
import {
  agentState,
  bootstrap,
  request,
  settingsWith,
  startupReady,
  uuid,
} from "../../test/support/store-fixtures.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { FileMailboxStore, mailboxSequenceLockPath } from "./mailbox.ts";
import { tryClaimProcessLockFair } from "./lock.ts";

let dir: string;
let clock: FakeClock;
let changes: MailboxChange[];
let sink: MailboxChangeSink;
let store: FileMailboxStore;
const settings = settingsWith();

const roots = () => ({
  mailboxRoot: join(dir, "mailboxes"),
  peersRoot: join(dir, "peers"),
  locksDir: join(dir, "locks"),
});

function build(notices?: MailboxChangeSink): FileMailboxStore {
  return new FileMailboxStore({
    ...roots(),
    kinds: KINDS,
    settings: () => settings,
    clock,
    ...(notices ? { notices } : {}),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pelegate-notices-"));
  clock = new FakeClock(1700000000000);
  changes = [];
  sink = { announce: (c) => void changes.push(c) };
  store = build(sink);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const box = () => store.locate("scope-session", "worker");
const kinds = () => changes.map((c) => c.kind);

test("claim of a new mailbox announces created once; a claim of an existing one announces nothing", () => {
  store.claim(box())();
  assert.deepEqual(kinds(), ["created"]);
  assert.equal(changes[0]!.mailbox, box());
  store.claim(box())();
  assert.deepEqual(kinds(), ["created"], "the directory already existed");
});

test("writeState, writeBootstrap and writeStartup each announce one state change with the scope", () => {
  store.writeState(box(), agentState());
  store.writeBootstrap(box(), bootstrap());
  store.writeStartup(box(), startupReady());
  assert.deepEqual(kinds(), ["state", "state", "state"]);
  assert.ok(changes.every((c) => c.mailbox === box()));
  assert.equal(changes[0]!.scopeId, "scope-session", "writeState knows the scope from the state");
  assert.equal(changes[1]!.scopeId, "scope-session", "the store learned the scope from writeState");
});

test("append announces a record with its kind directory and sequence, once; a duplicate id announces nothing", async () => {
  store.writeState(box(), agentState());
  changes.length = 0;
  const first = await store.append(box(), "request", request(1));
  assert.deepEqual(kinds(), ["record"]);
  assert.equal(changes[0]!.recordKind, "to-child");
  assert.equal(changes[0]!.seq, first.seq);
  await store.append(box(), "request", request(1));
  assert.deepEqual(kinds(), ["record"], "re-appending the same id wrote nothing");
  await store.append(box(), "request", request(2));
  assert.deepEqual(kinds(), ["record", "record"]);
  assert.equal(changes[1]!.seq, first.seq + 1);
});

test("markProcessed announces processed once; marking an id already processed announces nothing", async () => {
  store.writeState(box(), agentState());
  changes.length = 0;
  await store.markProcessed(box(), "child", uuid(1));
  await store.markProcessed(box(), "child", uuid(1));
  assert.deepEqual(kinds(), ["processed"]);
});

test("delete announces deleted with the record's directory and sequence; deleting a missing record announces nothing", async () => {
  store.writeState(box(), agentState());
  const stored = await store.append(box(), "request", request(1));
  changes.length = 0;
  store.delete(box(), "request", uuid(1));
  store.delete(box(), "request", uuid(1));
  assert.deepEqual(kinds(), ["deleted"]);
  assert.equal(changes[0]!.recordKind, "to-child");
  assert.equal(changes[0]!.seq, stored.seq);
});

test("a record quarantined by list announces deleted (it left its kind directory)", async () => {
  store.writeState(box(), agentState());
  await store.append(box(), "request", request(1));
  writeFileSync(join(box(), "to-child", `000000000001-request-${uuid(1)}.json`), "{broken");
  changes.length = 0;
  store.list(box(), ["request"], { onInvalid: () => {} });
  assert.deepEqual(kinds(), ["deleted"]);
  assert.equal(changes[0]!.recordKind, "to-child");
  assert.equal(changes[0]!.seq, 1);
});

test("reset announces reset once", async () => {
  store.writeState(box(), agentState());
  await store.append(box(), "request", request(1));
  changes.length = 0;
  store.reset(box());
  assert.deepEqual(kinds(), ["reset"]);
});

test("remove announces removed; a veto announces nothing", () => {
  store.writeState(box(), agentState());
  changes.length = 0;
  assert.equal(
    store.remove(box(), () => false),
    false,
  );
  assert.deepEqual(kinds(), [], "the removal was vetoed, nothing changed");
  assert.equal(store.remove(box()), true);
  assert.deepEqual(kinds(), ["removed"]);
  changes.length = 0;
  store.writeState(box(), agentState());
  changes.length = 0;
  assert.equal(
    store.remove(box(), () => true),
    true,
  );
  assert.deepEqual(kinds(), ["removed"]);
});

test("a retention sweep that removes a mailbox announces removed for it", () => {
  store.writeState(box(), agentState({ lifecycle: "settled", updatedAt: clock.now() }));
  clock.advance(settings.mailbox.retentionMs + 1);
  changes.length = 0;
  assert.deepEqual(store.collect(store.retentionCutoff()).removed, [box()]);
  assert.deepEqual(kinds(), ["removed"]);
  assert.equal(changes[0]!.mailbox, box());
});

test("peer inboxes are never announced", async () => {
  const inbox = store.peerInbox("sess-1");
  store.claim(inbox)();
  await store.markProcessed(inbox, "peer", uuid(1));
  store.reset(inbox);
  assert.equal(store.remove(inbox), true);
  assert.deepEqual(changes, []);
});

test("a change carries a monotonic durable time not in the future", async () => {
  // pelegate-real-time: durableAt must fall inside a monotonic before/after window; load only widens it
  const before = performance.now();
  store.writeState(box(), agentState());
  await store.append(box(), "request", request(1));
  // pelegate-real-time: upper edge of the same before/after window
  const after = performance.now();
  for (const c of changes) {
    assert.ok(
      c.durableAt !== undefined && c.durableAt >= before && c.durableAt <= after,
      kinds().join(),
    );
  }
});

test("the sink runs after the sequence locks are released", async () => {
  store.writeState(box(), agentState());
  const held: boolean[] = [];
  const seen = build({
    announce(change) {
      if (change.kind !== "record" && change.kind !== "processed") return;
      const directory = change.kind === "record" ? join(box(), "to-child") : box();
      const release = tryClaimProcessLockFair(
        mailboxSequenceLockPath(join(dir, "locks"), directory),
        { name: "probe", occupiedMessage: "held" },
        1000,
      );
      held.push(release === undefined);
      release?.();
    },
  });
  await seen.append(box(), "request", request(1));
  await seen.markProcessed(box(), "child", uuid(1));
  assert.deepEqual(held, [false, false], "the probe claimed both locks, so they were free");
});

test("a sink that throws leaves every write intact", async () => {
  const thrower = build({
    announce() {
      throw new Error("sink defect");
    },
  });
  thrower.claim(box())();
  thrower.writeState(box(), agentState());
  thrower.writeBootstrap(box(), bootstrap());
  thrower.writeStartup(box(), startupReady());
  const stored = await thrower.append(box(), "request", request(1));
  await thrower.markProcessed(box(), "child", uuid(1));
  assert.equal(thrower.readState(box())?.label, "worker");
  assert.equal(thrower.read(box(), "request", uuid(1))?.seq, stored.seq);
  assert.equal(thrower.isProcessed(box(), "child", uuid(1)), true);
  thrower.delete(box(), "request", uuid(1));
  assert.equal(thrower.read(box(), "request", uuid(1)), undefined);
  thrower.reset(box());
  assert.equal(thrower.remove(box()), true);
  assert.equal(existsSync(box()), false);
});

test("a store without a sink writes exactly as before (negative control)", async () => {
  const bare = build();
  bare.writeState(box(), agentState());
  await bare.append(box(), "request", request(1));
  assert.deepEqual(changes, []);
  assert.equal(basename(box()).length, 32);
  mkdirSync(join(dir, "unused"), { recursive: true });
});
