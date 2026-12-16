// The scope index and the root-listing reuse of the watch poll. Both are caches: every test that
// gives the cache a wrong or missing value checks that the store still acts on the mailbox's own
// state.json. Controls (marked) pass without the feature; the rest fail without it.

import assert from "node:assert/strict";
import fs, {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, type TestContext, test } from "node:test";
import { KINDS } from "../kinds/registry.ts";
import type { Logger } from "../ports/runtime.ts";
import { agentState, settingsWith } from "../../test/support/store-fixtures.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import type { Settings } from "../settings/schema.ts";
import { FileMailboxStore } from "./mailbox.ts";
import { mailboxDirName } from "./paths.ts";
import { readScopeIndex, writeScopeIndex } from "./scope-index.ts";

const OWN = "scope-own";
const HOUR = 3_600_000;

let dir: string;
let warnings: string[];
let clock: FakeClock;
const root = () => join(dir, "mailboxes");
const indexPath = () => join(dir, "mailbox-scope-index.json");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pelegate-scope-index-"));
  warnings = [];
  // An hour past every file's real mtime, so the root's mtime is older than the granularity guard.
  clock = new FakeClock(Date.now() + HOUR);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const logger: Logger = {
  debug() {},
  info() {},
  warn: (message: string) => void warnings.push(message),
  error() {},
};

function makeStore(options: { index?: boolean; settings?: Settings } = {}): FileMailboxStore {
  const settings = options.settings ?? settingsWith();
  return new FileMailboxStore({
    mailboxRoot: root(),
    peersRoot: join(dir, "peers"),
    locksDir: join(dir, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock,
    logger,
    ...(options.index === false ? {} : { scopeIndexPath: indexPath() }),
  });
}

/** Creates a mailbox the way a build without the index does. */
function seed(scope: string, label: string): string {
  const store = makeStore({ index: false });
  const box = store.locate(scope, label);
  store.writeState(box, agentState({ scopeId: scope, label }));
  return box;
}

function seedMany(): void {
  for (const label of ["a", "b", "c"]) seed(OWN, label);
  for (const scope of ["scope-x", "scope-y", "scope-z"])
    for (const label of ["a", "b", "c", "d"]) seed(scope, label);
  age();
}

/** Makes the root look untouched for an hour. */
function age(): void {
  const old = new Date(Date.now() - HOUR);
  utimesSync(root(), old, old);
}

interface Spy {
  rootListings(): number;
  stateReads(): string[];
}

function spy(t: TestContext): Spy {
  const readdir = fs.readdirSync as (...args: unknown[]) => unknown;
  const readFile = fs.readFileSync as (...args: unknown[]) => unknown;
  let listings = 0;
  const states: string[] = [];
  t.mock.method(fs, "readdirSync", (...args: unknown[]) => {
    if (String(args[0]) === root()) listings += 1;
    return readdir(...args);
  });
  t.mock.method(fs, "readFileSync", (...args: unknown[]) => {
    if (String(args[0]).endsWith("/state.json")) states.push(String(args[0]));
    return readFile(...args);
  });
  syncBuiltinESMExports();
  return { rootListings: () => listings, stateReads: () => states };
}

const ownBoxes = () => ["a", "b", "c"].map((label) => join(root(), mailboxDirName(OWN, label)));

// -- the watch poll reuses the root listing -------------------------------------------------

test("an idle poll lists the root once, not on every tick", (t) => {
  seedMany();
  const store = makeStore();
  const s = spy(t);
  const stop = store.watchAll(() => {}, { scopeId: OWN });
  try {
    const after = s.rootListings();
    clock.advance(10_000);
    assert.equal(s.rootListings() - after, 0, "ticks with an unchanged root list nothing");
  } finally {
    stop();
  }
});

test("control: rootRelistMaxMs 0 lists the root on every tick", (t) => {
  seedMany();
  const store = makeStore({ settings: settingsWith({ mailbox: { rootRelistMaxMs: 0 } }) });
  const s = spy(t);
  const stop = store.watchAll(() => {}, { scopeId: OWN });
  try {
    const after = s.rootListings();
    clock.advance(10_000);
    assert.ok(s.rootListings() - after >= 10, "one listing per tick or more");
  } finally {
    stop();
  }
});

test("control: a root whose mtime is not behind the clock is listed on every tick", (t) => {
  seedMany();
  // The mtime is ahead of the fake clock for every tick below, however long the real test takes.
  clock = new FakeClock(Date.now());
  const ahead = new Date(clock.now() + HOUR);
  utimesSync(root(), ahead, ahead);
  const store = makeStore();
  const s = spy(t);
  const stop = store.watchAll(() => {}, { scopeId: OWN });
  try {
    const after = s.rootListings();
    clock.advance(5000);
    assert.ok(s.rootListings() - after >= 5, "a root changed this recently is not trusted");
  } finally {
    stop();
  }
});

test("a listing is reused only if the root's mtime was more than the granularity behind the clock", (t) => {
  // The fake clock does not move while the watcher starts, so what is listed there depends on
  // the mtime alone: a listing the poll cannot trust is taken again by the watch attach, a
  // trusted one is reused by it.
  const listingsAtStart = (mtimeBehindMs: number): number => {
    rmSync(dir, { recursive: true, force: true });
    seedMany();
    clock = new FakeClock(Date.now() + HOUR);
    const behind = new Date(clock.now() - mtimeBehindMs);
    utimesSync(root(), behind, behind);
    const s = spy(t);
    makeStore().watchAll(() => {}, { scopeId: OWN })();
    const listings = s.rootListings();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    return listings;
  };
  assert.equal(listingsAtStart(100), 2, "100 ms behind: listed again by the attach");
  assert.equal(listingsAtStart(HOUR), 1, "an hour behind: the listing is reused");
});

test("a mailbox another process adds to the scope is seen on the next tick", () => {
  seedMany();
  const store = makeStore();
  let calls = 0;
  const stop = store.watchAll(() => (calls += 1), { scopeId: OWN });
  try {
    clock.advance(2000);
    assert.equal(calls, 0);
    seed(OWN, "late"); // root mtime moves: the listing is stale and is taken again
    clock.advance(2000);
    assert.ok(calls >= 1, "the new own-scope mailbox changed the signature");
  } finally {
    stop();
  }
});

test("a change the root's timestamp hides is found by the forced relist, and not before", () => {
  seedMany();
  const store = makeStore();
  let calls = 0;
  const stop = store.watchAll(() => (calls += 1), { scopeId: OWN });
  try {
    clock.advance(2000);
    const before = statSync(root());
    seed(OWN, "hidden");
    utimesSync(root(), before.atime, before.mtime); // a cache that hides the change from stat
    assert.equal(statSync(root()).ino, before.ino);
    clock.advance(30_000);
    assert.equal(calls, 0, "within rootRelistMaxMs the stale listing stands");
    clock.advance(40_000);
    assert.ok(calls >= 1, "past rootRelistMaxMs the root is listed again");
  } finally {
    stop();
  }
});

test("control: a mailbox this process creates is seen at once even if the root's mtime is hidden", () => {
  seedMany();
  const store = makeStore();
  let calls = 0;
  const stop = store.watchAll(() => (calls += 1), { scopeId: OWN });
  try {
    clock.advance(2000);
    const before = statSync(root());
    const box = store.locate(OWN, "mine");
    store.writeState(box, agentState({ scopeId: OWN, label: "mine" }));
    utimesSync(root(), before.atime, before.mtime);
    clock.advance(2000);
    assert.ok(calls >= 1);
  } finally {
    stop();
  }
});

// -- the scope index -------------------------------------------------------------------------

test("a session that starts after another reads no foreign state.json, and none of it is opened", (t) => {
  seedMany();
  const first = makeStore();
  first.scan(OWN); // learns every scope by reading state, then writes the index
  const index = readScopeIndex(indexPath(), 1 << 20);
  assert.equal(index.entries.size, 15);

  const second = makeStore();
  const s = spy(t);
  const result = second.scan(OWN);
  const stop = second.watchAll(() => {}, { scopeId: OWN, content: true });
  stop();
  assert.equal(result.entries.length, 3);
  assert.deepEqual(
    [...new Set(s.stateReads())].sort(),
    ownBoxes()
      .map((b) => join(b, "state.json"))
      .sort(),
    "only the own scope's state files are read",
  );
});

test("control: without an index every state.json is read to learn the scopes", (t) => {
  seedMany();
  makeStore({ index: false }).scan(OWN);
  const second = makeStore({ index: false });
  const s = spy(t);
  second.scan(OWN);
  assert.equal(new Set(s.stateReads()).size, 15);
  assert.equal(statSyncMissing(indexPath()), true, "no file is written without a path");
});

test("a directory made by a build without the index is read once, then indexed", (t) => {
  seedMany();
  makeStore().scan(OWN);
  const late = join(root(), mailboxDirName("scope-x", "old-build"));
  seed("scope-x", "old-build");
  age();
  const second = makeStore();
  const s = spy(t);
  second.scan(OWN);
  assert.deepEqual(
    s.stateReads().filter((p) => p.startsWith(late)),
    [join(late, "state.json")],
    "learned by one read",
  );
  const third = makeStore();
  const s3 = spy(t);
  third.scan(OWN);
  assert.equal(s3.stateReads().filter((p) => p.startsWith(late)).length, 0, "then persisted");
});

for (const [name, content] of [
  ["garbage", "{not json"],
  ["another version", JSON.stringify({ version: 2, scopes: [OWN], entries: {} })],
  ["wrong shape", JSON.stringify({ version: 1, scopes: "x", entries: [] })],
  ["oversize", " ".repeat(70_000)],
] as const) {
  test(`an index that is ${name} is ignored, reported once, and rewritten`, () => {
    seedMany();
    writeFileSync(indexPath(), content);
    const store = makeStore({
      settings: settingsWith({ mailbox: { scopeIndexLimitBytes: 65536 } }),
    });
    const result = store.scan(OWN);
    assert.equal(result.entries.length, 3, "own mailboxes are still found");
    assert.equal(result.issues.length, 0);
    const rebuilt = readScopeIndex(indexPath(), 1 << 20);
    assert.equal(rebuilt.ignored, undefined);
    assert.equal(rebuilt.entries.size, 15);
    assert.equal(warnings.filter((w) => w.includes("scope index")).length, 1);
  });
}

test("entries that name a missing or malformed directory are dropped", () => {
  seedMany();
  const ghost = mailboxDirName("scope-gone", "x");
  const own = mailboxDirName(OWN, "a");
  writeFileSync(
    indexPath(),
    JSON.stringify({
      version: 1,
      scopes: [OWN, "scope-gone"],
      entries: {
        [ghost]: [1, "x"],
        "../x": [0, "a"],
        [own]: [7, "a"],
        [mailboxDirName(OWN, "b")]: 0,
      },
    }),
  );
  const store = makeStore();
  assert.equal(store.scan(OWN).entries.length, 3);
  const after = readScopeIndex(indexPath(), 1 << 20).entries;
  assert.equal(
    after.has(ghost),
    false,
    "the entry for a missing directory is pruned at the next write",
  );
  assert.equal(after.size, 15);
});

for (const [name, scopes, label] of [
  ["names another scope", ["someone-else"], "a"],
  ["has a label that does not match", [OWN], "b"],
] as const) {
  test(`a well-formed entry that ${name} never hides the mailbox and is never written back`, () => {
    seedMany();
    writeFileSync(
      indexPath(),
      JSON.stringify({ version: 1, scopes, entries: { [mailboxDirName(OWN, "a")]: [0, label] } }),
    );
    const first = makeStore();
    let calls = 0;
    const stop = first.watchAll(() => (calls += 1), { scopeId: OWN });
    try {
      assert.equal(first.scan(OWN).entries.length, 3, "own mailbox a is listed");
      clock.advance(2000);
      const state = agentState({ scopeId: OWN, label: "a", lifecycle: "settled" });
      makeStore({ index: false }).writeState(join(root(), mailboxDirName(OWN, "a")), state);
      clock.advance(2000);
      assert.ok(calls >= 1, "the poll sees a state change of that mailbox");
    } finally {
      stop();
    }
    assert.equal(makeStore().scan(OWN).entries.length, 3, "a later session lists it too");
    const text = readFileSync(indexPath(), "utf8");
    assert.equal(text.includes("someone-else"), false, "the wrong scope is not persisted");
    assert.equal(
      readScopeIndex(indexPath(), 1 << 20).entries.get(mailboxDirName(OWN, "a"))?.scopeId,
      OWN,
    );
  });
}

test("a stale temp file of the index is removed on the next write; other files are kept", () => {
  seedMany();
  const stale = join(
    dir,
    `.mailbox-scope-index.json.${"1".repeat(8)}-1111-1111-1111-${"1".repeat(12)}.tmp`,
  );
  const fresh = join(
    dir,
    `.mailbox-scope-index.json.${"2".repeat(8)}-2222-2222-2222-${"2".repeat(12)}.tmp`,
  );
  const other = join(dir, `.other.json.${"3".repeat(8)}-3333-3333-3333-${"3".repeat(12)}.tmp`);
  for (const path of [stale, fresh, other]) writeFileSync(path, "x");
  const old = new Date(Date.now() - 30 * 86_400_000);
  for (const path of [stale, other]) utimesSync(path, old, old);
  // The clock is an hour ahead, so "older than the retention period" is judged against the clock.
  clock = new FakeClock(Date.now() + 14 * 86_400_000);
  const recent = new Date(clock.now() - 3_600_000);
  utimesSync(fresh, recent, recent);
  makeStore().scan(OWN);
  assert.equal(statSyncMissing(stale), true, "the old temp of the index is removed");
  assert.equal(statSyncMissing(fresh), false, "a recent one may belong to a running writer");
  assert.equal(statSyncMissing(other), false, "a temp file of another name is not ours");
});

test("a temp file that cannot be removed after a good write is not reported as a failed write", (t) => {
  seedMany();
  const stale = join(
    dir,
    `.mailbox-scope-index.json.${"1".repeat(8)}-1111-1111-1111-${"1".repeat(12)}.tmp`,
  );
  writeFileSync(stale, "x");
  const old = new Date(Date.now() - 30 * 86_400_000);
  utimesSync(stale, old, old);
  clock = new FakeClock(Date.now() + 14 * 86_400_000);
  const unlink = fs.unlinkSync as (...args: unknown[]) => unknown;
  t.mock.method(fs, "unlinkSync", (...args: unknown[]) => {
    if (String(args[0]) === stale)
      throw Object.assign(new Error("EPERM: not permitted"), { code: "EPERM" });
    return unlink(...args);
  });
  syncBuiltinESMExports();
  makeStore().scan(OWN);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(readScopeIndex(indexPath(), 1 << 20).entries.size, 15, "the index was written");
  assert.equal(warnings.filter((w) => w.includes("could not be written")).length, 0);
  assert.equal(warnings.filter((w) => w.includes("could not be removed")).length, 1);
});

test("writing the index does not fsync, and a session that meets one new directory verifies one entry", (t) => {
  seedMany();
  makeStore().scan(OWN); // writes the index
  const fsync = fs.fsyncSync as (...args: unknown[]) => unknown;
  let syncs = 0;
  t.mock.method(fs, "fsyncSync", (...args: unknown[]) => {
    syncs += 1;
    return fsync(...args);
  });
  const hash = crypto.createHash;
  let hashes = 0;
  t.mock.method(crypto, "createHash", (...args: unknown[]) => {
    hashes += 1;
    return (hash as (...a: unknown[]) => unknown)(...args);
  });
  syncBuiltinESMExports();
  const session = makeStore();
  session.scan(OWN); // one session start: learns every directory from the index
  const stop = session.watchAll(() => {}, { scopeId: OWN });
  try {
    seed("scope-x", "spawned"); // the root changes: the next tick lists it and meets one new directory
    syncs = 0;
    hashes = 0;
    clock.advance(2000);
    assert.equal(syncs, 0, "the index is a cache and is written without a sync");
    assert.ok(hashes <= 10, `one new directory is verified, not the whole file (${hashes} hashes)`);
    assert.equal(
      readScopeIndex(indexPath(), 1 << 20).entries.has(mailboxDirName("scope-x", "spawned")),
      true,
    );
  } finally {
    stop();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("an index that cannot be rewritten is reported once per cause, not on every relist", () => {
  seedMany();
  mkdirSync(indexPath()); // a directory: not a readable file, and the rename over it fails
  mkdirSync(join(root(), "f".repeat(32))); // claimed, no state yet: its scope stays unknown, so every scan consults the index
  const store = makeStore();
  for (let i = 0; i < 3; i++) store.scan(OWN);
  assert.equal(warnings.filter((w) => w.includes("ignored")).length, 1);
  assert.equal(warnings.filter((w) => w.includes("could not be written")).length, 1);
});

// -- the index file ---------------------------------------------------------------------------

test("the index file round-trips, refuses to grow past its limit, and skips malformed entries", () => {
  mkdirSync(dir, { recursive: true });
  const a = mailboxDirName("s1", "a");
  const b = mailboxDirName("s2", "b");
  const entries = new Map([
    [a, { scopeId: "s1", label: "a" }],
    [b, { scopeId: "s2", label: "b" }],
  ]);
  writeScopeIndex(indexPath(), entries, 1 << 20);
  assert.deepEqual(readScopeIndex(indexPath(), 1 << 20).entries, entries);
  assert.throws(() => writeScopeIndex(indexPath(), entries, 10), /scopeIndexLimitBytes/);
  const missing = readScopeIndex(join(dir, "none.json"), 1 << 20);
  assert.equal(missing.ignored, undefined, "a missing file is not worth a warning");
  assert.equal(missing.entries.size, 0);
  assert.equal(JSON.parse(readFileSync(indexPath(), "utf8")).version, 1);
});

function statSyncMissing(path: string): boolean {
  try {
    statSync(path);
    return false;
  } catch {
    return true;
  }
}
