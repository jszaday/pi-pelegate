// The opt-in parsed state.json cache of readState and scan (#212). A read that does not ask for it
// is always fresh. Every test that makes the cache serve a wrong
// value would fail without the rule it pins; controls (marked) pass without the cache.

import assert from "node:assert/strict";
import fs, {
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, type TestContext, test } from "node:test";
import { KINDS } from "../kinds/registry.ts";
import { agentState, settingsWith } from "../../test/support/store-fixtures.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import type { Settings } from "../settings/schema.ts";
import { FileMailboxStore } from "./mailbox.ts";

const HOUR = 3_600_000;
const OWN = "scope-own";
const CACHED = { cached: true };

let dir: string;
let clock: FakeClock;
const root = () => join(dir, "mailboxes");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pelegate-state-cache-"));
  // An hour past every file's real mtime, so a file is older than the granularity guard.
  clock = new FakeClock(Date.now() + HOUR);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeStore(settings: Settings = settingsWith()): FileMailboxStore {
  return new FileMailboxStore({
    mailboxRoot: root(),
    peersRoot: join(dir, "peers"),
    locksDir: join(dir, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock,
  });
}

/** A store with one written, aged mailbox; returns the store, mailbox and state file path. */
function seeded(settings?: Settings, patch = {}) {
  const store = makeStore(settings);
  const box = store.locate(OWN, "worker");
  store.writeState(box, agentState({ scopeId: OWN, label: "worker", cwd: "/work", ...patch }));
  const file = join(box, "state.json");
  age(file);
  return { store, box, file };
}

function age(file: string): Date {
  const old = new Date(Date.now() - HOUR);
  utimesSync(file, old, old);
  return old;
}

/** Counts reads of any state.json. */
function countReads(t: TestContext): () => number {
  const read = fs.readFileSync as (...args: unknown[]) => unknown;
  let n = 0;
  t.mock.method(fs, "readFileSync", (...args: unknown[]) => {
    if (String(args[0]).endsWith("/state.json")) n += 1;
    return read(...args);
  });
  syncBuiltinESMExports();
  return () => n;
}

test("an unchanged state.json is parsed once, not on every read", (t) => {
  const { store, box } = seeded();
  const reads = countReads(t);
  const first = store.readState(box, CACHED);
  for (let i = 0; i < 5; i += 1) assert.deepEqual(store.readState(box, CACHED), first);
  assert.equal(reads(), 1);
});

test("control: with stateCacheMaxMs 0 every read parses", (t) => {
  const { store, box } = seeded(settingsWith({ mailbox: { stateCacheMaxMs: 0 } }));
  const reads = countReads(t);
  for (let i = 0; i < 3; i += 1) store.readState(box, CACHED);
  assert.equal(reads(), 3);
});

test("an atomic rewrite with the same size and restored mtime is read fresh", () => {
  const { store, box, file } = seeded();
  assert.equal(store.readState(box, CACHED)?.cwd, "/work");
  const old = statSync(file).mtime;
  const text = readFileSync(file, "utf8");
  assert.equal(text.includes("/work"), true);
  writeFileSync(file + ".new", text.replace("/work", "/wxyz"));
  renameSync(file + ".new", file); // a new inode
  utimesSync(file, old, old);
  assert.equal(store.readState(box, CACHED)?.cwd, "/wxyz");
});

test("an in-place rewrite with the same size, inode and restored mtime is read fresh", () => {
  const { store, box, file } = seeded();
  assert.equal(store.readState(box, CACHED)?.cwd, "/work");
  const before = statSync(file);
  writeFileSync(file, readFileSync(file, "utf8").replace("/work", "/wxyz"));
  utimesSync(file, before.atime, before.mtime);
  const after = statSync(file);
  assert.equal(after.ino, before.ino);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(store.readState(box, CACHED)?.cwd, "/wxyz", "the ctime still moved");
});

test("a state.json whose mtime is within the granularity guard is read every time", (t) => {
  const { store, box, file } = seeded();
  const recent = new Date(clock.now() - 100);
  utimesSync(file, recent, recent);
  const reads = countReads(t);
  store.readState(box, CACHED);
  store.readState(box, CACHED);
  assert.equal(reads(), 2, "a same-tick rewrite could share the key, so it is not trusted");
  clock.advance(5000);
  store.readState(box, CACHED);
  store.readState(box, CACHED);
  assert.equal(reads(), 3, "once old enough it is read once more and then reused");
});

test("this store's own write is read fresh even if stat shows the old file", (t) => {
  const { store, box, file } = seeded();
  assert.equal(store.readState(box, CACHED)?.cwd, "/work");
  const old = statSync(file);
  store.writeState(box, agentState({ scopeId: OWN, label: "worker", cwd: "/wxyz" }));
  // The new file's stat is made to look exactly like the cached one's.
  const stat = fs.statSync as (...args: unknown[]) => unknown;
  t.mock.method(fs, "statSync", (...args: unknown[]) =>
    String(args[0]) === file ? old : stat(...args),
  );
  syncBuiltinESMExports();
  assert.equal(store.readState(box, CACHED)?.cwd, "/wxyz");
});

test("mutating a returned state changes neither the next read nor the cache", () => {
  const { store, box } = seeded();
  const miss = store.readState(box, CACHED)!;
  miss.cwd = "/mutated";
  (miss as { extra?: number }).extra = 1;
  const hit = store.readState(box, CACHED)!;
  assert.equal(hit.cwd, "/work");
  assert.equal("extra" in hit, false);
  hit.cwd = "/mutated-again";
  assert.equal(store.readState(box, CACHED)!.cwd, "/work");
});

test("a change stat hides is seen once the entry is older than stateCacheMaxMs, and not before", (t) => {
  const { store, box, file } = seeded();
  assert.equal(store.readState(box, CACHED)?.cwd, "/work");
  const old = statSync(file);
  writeFileSync(file, readFileSync(file, "utf8").replace("/work", "/wxyz"));
  const stat = fs.statSync as (...args: unknown[]) => unknown; // an attribute cache (NFS)
  t.mock.method(fs, "statSync", (...args: unknown[]) =>
    String(args[0]) === file ? old : stat(...args),
  );
  syncBuiltinESMExports();
  clock.advance(30_000);
  assert.equal(
    store.readState(box, CACHED)?.cwd,
    "/work",
    "within the bound the cached state stands",
  );
  clock.advance(40_000);
  assert.equal(store.readState(box, CACHED)?.cwd, "/wxyz", "past the bound the file is read again");
});

test("a state over a lowered limit is reported, not served from the cache", () => {
  const { store, box, file } = seeded();
  store.readState(box, CACHED);
  const size = statSync(file).size;
  assert.ok(size > 1);
  // Same store, lower limit: the cached entry is larger than the limit and must not be served.
  const limited = new FileMailboxStore({
    mailboxRoot: root(),
    peersRoot: join(dir, "peers"),
    locksDir: join(dir, "locks"),
    kinds: KINDS,
    settings: (() => {
      let calls = 0;
      return () =>
        calls++ === 0 ? settingsWith() : settingsWith({ mailbox: { stateLimitBytes: 1 } });
    })(),
    clock,
  });
  limited.readState(box, CACHED); // first settings call: the cache is filled under the normal limit
  assert.throws(() => limited.readState(box, CACHED), /over its limit/);
});

/** Makes stat report the old file for `file`, the way an attribute cache would (NFS). */
function hideChanges(t: TestContext, file: string, old: unknown): void {
  const stat = fs.statSync as (...args: unknown[]) => unknown;
  t.mock.method(fs, "statSync", (...args: unknown[]) =>
    String(args[0]) === file ? old : stat(...args),
  );
  syncBuiltinESMExports();
}

test("a default readState parses every call and sees a change stat hides; a cached one does not", (t) => {
  const { store, box, file } = seeded();
  assert.equal(store.readState(box, CACHED)?.cwd, "/work");
  const before = statSync(file);
  writeFileSync(file, readFileSync(file, "utf8").replace("/work", "/wxyz"));
  hideChanges(t, file, before);
  const reads = countReads(t);
  assert.equal(store.readState(box, CACHED)?.cwd, "/work", "the opt-in read may be that late");
  assert.equal(store.readState(box)?.cwd, "/wxyz", "the default read must see the file");
  assert.equal(store.readState(box)?.cwd, "/wxyz");
  assert.equal(reads(), 2, "each default read parsed");
});

test("a default scan parses every mailbox; a cached scan reuses unchanged ones", (t) => {
  const { store } = seeded();
  const reads = countReads(t);
  store.scan(OWN, CACHED);
  store.scan(OWN, CACHED);
  assert.equal(reads(), 1, "the second cached scan parsed nothing");
  store.scan(OWN);
  store.scan(OWN);
  assert.equal(reads(), 3, "each default scan parsed the mailbox");
});

test("scanBatches always reads fresh", (t) => {
  const { store } = seeded();
  store.scan(OWN, CACHED);
  const reads = countReads(t);
  for (const run of [1, 2]) {
    const steps = store.scanBatches(10, OWN);
    while (!steps.next().done);
    assert.equal(reads(), run);
  }
});

/** The one tombstone directory `retire` left in the mailbox root. */
function tombstone(): string {
  const names = readdirSync(root()).filter((name) => name.startsWith(".removed."));
  assert.equal(names.length, 1);
  return join(root(), names[0]!);
}

test("retire drops the cached state: the mailbox put back under its name is parsed again", (t) => {
  const { store, box } = seeded();
  assert.equal(store.readState(box, CACHED)?.cwd, "/work");
  const reads = countReads(t);
  store.retire(box);
  // No read in between: a cached read of the missing file would itself drop the entry. Put the very
  // same files back (same inode, mtime and ctime) to see whether one survived the retire.
  renameSync(tombstone(), box);
  assert.equal(store.readState(box, CACHED)?.cwd, "/work");
  assert.equal(reads(), 1, "the entry was dropped, so the restored file was parsed again");
});

test("control: a rename away and back that is not a retire leaves the cache entry usable", (t) => {
  const { store, box } = seeded();
  assert.equal(store.readState(box, CACHED)?.cwd, "/work");
  const reads = countReads(t);
  renameSync(box, join(root(), ".moved"));
  renameSync(join(root(), ".moved"), box);
  assert.equal(store.readState(box, CACHED)?.cwd, "/work");
  assert.equal(reads(), 0, "the probe can see a surviving entry");
});

test("a tombstone is no mailbox: cached and default scans and scanBatches skip it, reading nothing of it", (t) => {
  const { store, box } = seeded();
  const live = store.locate(OWN, "other");
  store.writeState(live, agentState({ scopeId: OWN, label: "other", cwd: "/live" }));
  age(join(live, "state.json"));
  store.scan(undefined, CACHED);
  store.retire(box);
  assert.ok(tombstone());
  const reads = countReads(t);
  const live1 = (entries: readonly { mailbox: string }[]) => entries.map((e) => e.mailbox);
  for (const scan of [
    store.scan(undefined, CACHED),
    store.scan(undefined),
    store.scan(OWN, CACHED),
  ]) {
    assert.deepEqual(live1(scan.entries), [live]);
    assert.deepEqual(scan.issues, []);
  }
  const steps = store.scanBatches(1);
  let step = steps.next();
  while (!step.done) step = steps.next();
  assert.deepEqual(live1(step.value.entries), [live]);
  assert.equal(reads(), 2, "only the live mailbox was parsed, by the default scan and scanBatches");
});
