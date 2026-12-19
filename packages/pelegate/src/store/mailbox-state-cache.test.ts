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
import { basename, join } from "node:path";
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

// One stat per state.json in a scan (#344): the scan's signature of a state, kept to skip one that
// is invalid in content, and the cache's validation share it. Each test below names the mutation it catches.

/** Counts stats per path (statSync is the store's only stat of these paths). */
function countStats(t: TestContext): (path: string) => number {
  const stat = fs.statSync as (...args: unknown[]) => unknown;
  const counts = new Map<string, number>();
  t.mock.method(fs, "statSync", (...args: unknown[]) => {
    const path = String(args[0]);
    counts.set(path, (counts.get(path) ?? 0) + 1);
    return stat(...args);
  });
  syncBuiltinESMExports();
  return (path) => counts.get(path) ?? 0;
}

/** Three aged mailboxes of OWN; returns the store and their directories. */
function seededThree() {
  const store = makeStore();
  const boxes = ["a", "b", "c"].map((label) => {
    const box = store.locate(OWN, label);
    store.writeState(box, agentState({ scopeId: OWN, label, cwd: `/work-${label}` }));
    age(join(box, "state.json"));
    return box;
  });
  return { store, boxes };
}

test("a cached scan stats each state.json once and its directory once, on a hit and on a miss", (t) => {
  const { store, boxes } = seededThree();
  const stats = countStats(t);
  const reads = countReads(t);
  store.scan(OWN, CACHED); // misses: each state is parsed under the stat the scan took
  for (const box of boxes) {
    assert.equal(stats(join(box, "state.json")), 1, "one stat of the state on a miss");
    assert.equal(stats(box), 1, "one stat of the directory");
  }
  assert.equal(reads(), 3);
  store.scan(OWN, CACHED); // hits
  for (const box of boxes) {
    assert.equal(stats(join(box, "state.json")), 2, "one more stat of the state on a hit");
    assert.equal(stats(box), 2);
  }
  assert.equal(reads(), 3, "the hits parsed nothing");
  // Mutation caught: readState(path, { cached }) in the scan again (two stats of each state).
});

test("a fresh scan still stats and reads each state.json itself", (t) => {
  const { store, boxes } = seededThree();
  store.scan(OWN, CACHED);
  const stats = countStats(t);
  const reads = countReads(t);
  store.scan(OWN);
  for (const box of boxes) assert.equal(stats(join(box, "state.json")), 2, "signature and read");
  assert.equal(reads(), 3, "every state parsed");
  // Mutation caught: the fresh scan reading through the shared stat (one stat, or no parse).
});

test("a fresh scan sees a change stat hides from the shared stat; a cached scan may not", (t) => {
  const { store, boxes } = seededThree();
  const file = join(boxes[0]!, "state.json");
  store.scan(OWN, CACHED);
  const before = statSync(file);
  writeFileSync(file, readFileSync(file, "utf8").replace("/work-a", "/wxyz-a"));
  hideChanges(t, file, before);
  const cwd = (scan: ReturnType<FileMailboxStore["scan"]>) =>
    scan.entries.find((e) => e.mailbox === boxes[0])?.state.cwd;
  assert.equal(cwd(store.scan(OWN, CACHED)), "/work-a", "the cached scan may be that late");
  assert.equal(cwd(store.scan(OWN)), "/wxyz-a", "the fresh scan must see the file");
  const steps = store.scanBatches(1, OWN);
  let step = steps.next();
  while (!step.done) step = steps.next();
  assert.equal(
    step.value.entries.find((e) => e.mailbox === boxes[0])?.state.cwd,
    "/wxyz-a",
    "and so must scanBatches",
  );
  // Mutation caught: either fresh path served from the cache.
});

test("a state rewritten between cached scans is seen, under the scan's one stat", () => {
  const { store, boxes } = seededThree();
  const file = join(boxes[1]!, "state.json");
  const cwd = () => store.scan(OWN, CACHED).entries.find((e) => e.mailbox === boxes[1])?.state.cwd;
  assert.equal(cwd(), "/work-b");
  assert.equal(cwd(), "/work-b", "served from the cache");
  // In place, same size, inode and mtime: only the ctime moves.
  const before = statSync(file);
  writeFileSync(file, readFileSync(file, "utf8").replace("/work-b", "/wxyz-b"));
  utimesSync(file, before.atime, before.mtime);
  assert.equal(cwd(), "/wxyz-b");
  // An atomic rewrite with the same size and restored mtime: a new inode.
  writeFileSync(file + ".new", readFileSync(file, "utf8").replace("/wxyz-b", "/wabc-b"));
  renameSync(file + ".new", file);
  utimesSync(file, before.atime, before.mtime);
  assert.equal(cwd(), "/wabc-b");
  // Mutation caught: validating the cache against a stat older than the scan's (one kept per file).
});

test("a cached scan drops a state that went missing, with no issue", () => {
  const { store, boxes } = seededThree();
  assert.equal(store.scan(OWN, CACHED).entries.length, 3);
  rmSync(join(boxes[2]!, "state.json"));
  const scan = store.scan(OWN, CACHED);
  assert.deepEqual(scan.entries.map((e) => e.mailbox).sort(), boxes.slice(0, 2).sort());
  assert.deepEqual(scan.issues, []);
  // Mutation caught: serving the cached entry when the shared stat failed.
});

test("a cached scan reports a state.json stat error and reads it again once the stat succeeds", (t) => {
  const { store, boxes } = seededThree();
  const file = join(boxes[0]!, "state.json");
  store.scan(OWN, CACHED);
  const stat = fs.statSync as (...args: unknown[]) => unknown;
  t.mock.method(fs, "statSync", (...args: unknown[]) => {
    if (String(args[0]) === file)
      throw Object.assign(new Error(`EIO: i/o error, stat '${file}'`), { code: "EIO" });
    return stat(...args);
  });
  syncBuiltinESMExports();
  for (let pass = 0; pass < 2; pass++) {
    const scan = store.scan(OWN, CACHED);
    assert.equal(scan.entries.length, 2, "not served from the cache");
    assert.equal(scan.issues.length, 1);
    assert.match(scan.issues[0]!.message, /EIO/);
  }
  t.mock.restoreAll();
  syncBuiltinESMExports();
  const healed = store.scan(OWN, CACHED);
  assert.equal(healed.entries.length, 3);
  assert.deepEqual(healed.issues, []);
  // Mutation caught: the same as above (a cached entry served despite the stat error).
});

test("a broken state is not read again by a cached scan until its file changes", (t) => {
  const { store, boxes } = seededThree();
  const file = join(boxes[0]!, "state.json");
  writeFileSync(file, "{not json");
  age(file);
  const reads = countReads(t);
  for (let pass = 0; pass < 3; pass++) {
    const { issues } = store.scan(OWN, CACHED);
    assert.equal(issues.length, 1, "still reported on every pass");
    assert.equal(issues[0]!.mailbox, boxes[0]);
  }
  assert.equal(reads(), 3, "the broken state was read once, the two good ones once each");
  writeFileSync(file, "{still not json");
  age(file);
  assert.equal(store.scan(OWN, CACHED).issues.length, 1);
  assert.equal(reads(), 4, "a change is read again");
  store.writeState(boxes[0]!, agentState({ scopeId: OWN, label: "a" }));
  const fixed = store.scan(OWN, CACHED);
  assert.deepEqual(fixed.issues, []);
  assert.equal(fixed.entries.length, 3);
  // Mutation caught: a signature that ignores the shared stat (read every pass, or never again).
});

test("the bounded issue list keeps the mailbox whose directory changed last, not whose state did", () => {
  // Why the scan keeps its directory stat (#344): the shared state.json stat would order these the
  // other way round, and a name that is not a directory would become an issue instead of skipped.
  const bounded = makeStore(settingsWith({ mailbox: { issueLimit: 1 } }));
  const boxes = ["one", "two"].map((label) => {
    const box = bounded.locate(OWN, label);
    bounded.writeState(box, agentState({ scopeId: OWN, label }));
    writeFileSync(join(box, "state.json"), "{not json");
    return box;
  });
  const at = (ms: number) => new Date(clock.now() - ms);
  // Both ways round, so the listing order cannot pass the test by chance.
  for (const [older, newer] of [boxes, [...boxes].reverse()]) {
    utimesSync(join(older!, "state.json"), at(HOUR), at(HOUR)); // its state changed last
    utimesSync(older!, at(3 * HOUR), at(3 * HOUR));
    utimesSync(join(newer!, "state.json"), at(2 * HOUR), at(2 * HOUR));
    utimesSync(newer!, at(2 * HOUR), at(2 * HOUR)); // its directory changed last
    for (const options of [CACHED, {}])
      assert.deepEqual(
        bounded.scan(OWN, options).issues.map((issue) => issue.mailbox),
        [newer],
      );
  }
  writeFileSync(join(root(), "f".repeat(basename(boxes[0]!).length)), "not a mailbox");
  for (const options of [CACHED, {}])
    assert.deepEqual(
      makeStore()
        .scan(OWN, options)
        .issues.map((issue) => issue.mailbox)
        .sort(),
      [...boxes].sort(),
      "a name that is not a directory is skipped",
    );
  // Mutations caught: ordering by the state.json stat, or dropping the directory stat.
});
