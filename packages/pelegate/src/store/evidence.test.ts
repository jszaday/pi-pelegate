// Behavior oracles ported from pi-herdsman extension/storage.test.ts (bounded snapshots, integrity,
// result refs), adapted to the flat EvidenceStore.

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { FakeIds } from "../../test/support/fake-ids.ts";
import {
  request,
  result,
  settingsWith,
  storeWorkspace,
  uuid,
  type StoreWorkspace,
} from "../../test/support/store-fixtures.ts";
import type { EvidenceStore } from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import { FileEvidenceStore, type ResultTextSource } from "./evidence.ts";
import { formatResultRef, parseResultRef } from "../kinds/result-ref.ts";
import { canonicalResultRef, resolveResultRef } from "./result-refs.ts";

let dir: string;
let ws: StoreWorkspace;
beforeEach(() => {
  ws = storeWorkspace();
  dir = mkdtempSync(join(tmpdir(), "pelegate-evidence-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  ws.cleanup();
});

function evidence(settings: Settings = ws.settings, resultText?: ResultTextSource) {
  return new FileEvidenceStore({
    root: join(dir, "evidence"),
    settings: () => settings,
    clock: ws.clock,
    ids: new FakeIds(),
    resultText,
  });
}

const source = (name: string, content: string | Buffer) => {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
};

test("snapshotFile copies a regular file, hashes it and stores it privately", async () => {
  const store = evidence();
  const item = await store.snapshotFile(source("notes.md", "alpha\nbeta\n"));
  assert.equal(item.name, "notes.md");
  assert.equal(item.bytes, 11);
  assert.equal(item.createdAt, ws.clock.now());
  assert.match(item.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(await store.get(item.id), item);
  assert.equal((await store.readPage(item.id, {})).text, "alpha\nbeta\n");
  assert.equal(statSync(join(dir, "evidence", item.id, "content")).mode & 0o777, 0o600);
});

test("a snapshot is immutable: later edits of the source do not change it", async () => {
  const store = evidence();
  const path = source("a.txt", "one");
  const item = await store.snapshotFile(path);
  writeFileSync(path, "two");
  assert.equal((await store.readPage(item.id, {})).text, "one");
});

test("snapshotFile refuses oversize, missing, non-text and non-regular files with cause and action", async () => {
  const store = evidence(settingsWith({ evidence: { snapshotMaxBytes: 4096 } }));
  await assert.rejects(
    store.snapshotFile(source("big.txt", "x".repeat(5000))),
    /larger than 4096 bytes.*raise the size setting/,
  );
  await assert.rejects(
    store.snapshotFile(join(dir, "missing.txt")),
    /Cannot snapshot.*check the path exists/,
  );
  await assert.rejects(
    store.snapshotFile(source("bin.dat", Buffer.from([0x61, 0x00, 0x62]))),
    /not UTF-8 text.*NUL.*convert it/,
  );
  await assert.rejects(
    store.snapshotFile(source("bad.txt", Buffer.from([0xc3, 0x28]))),
    /not UTF-8 text/,
  );
  await assert.rejects(store.snapshotFile(dir), /not a regular file/);
  // Negative control: a file at the limit is accepted.
  await store.snapshotFile(source("edge.txt", "x".repeat(4096)));
});

test("a symlink to a file is resolved to its realpath before snapshotting", async () => {
  const store = evidence();
  const real = source("real.txt", "payload");
  symlinkSync(real, join(dir, "link.txt"));
  const item = await store.snapshotFile(join(dir, "link.txt"));
  assert.equal(item.name, "real.txt");
  assert.equal((await store.readPage(item.id, {})).text, "payload");
});

test("an aborted signal stops a snapshot before it stores anything", async () => {
  const store = evidence();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(store.snapshotFile(source("a.txt", "x"), controller.signal), /abort/i);
  assert.equal(existsSync(join(dir, "evidence")), false);
});

test("putText stores text, sanitizes the name and enforces the snapshot limit", async () => {
  const store = evidence(settingsWith({ evidence: { snapshotMaxBytes: 4096 } }));
  const item = await store.putText("../weird name?.md", "héllo");
  assert.equal(item.name, "weird_name_.md");
  assert.equal(item.bytes, Buffer.byteLength("héllo"));
  await assert.rejects(
    store.putText("n", "x".repeat(5000)),
    /evidence\.snapshotMaxBytes.*shorten it or raise/,
  );
});

test("get is undefined for unknown, malformed and traversal ids", async () => {
  const store = evidence();
  assert.equal(await store.get(uuid(404)), undefined);
  assert.equal(await store.get("../../etc/passwd"), undefined);
  await assert.rejects(store.readPage(uuid(404), {}), /was not found.*attach it again/);
});

test("tampered content fails the integrity check on read", async () => {
  const store = evidence();
  const item = await store.putText("a.txt", "original");
  writeFileSync(join(dir, "evidence", item.id, "content"), "forged!!");
  await assert.rejects(store.readPage(item.id, {}), /integrity check/);
});

test("corrupt metadata names the directory and the action", async () => {
  const store = evidence();
  const item = await store.putText("a.txt", "x");
  writeFileSync(join(dir, "evidence", item.id, "meta.json"), "{nope");
  await assert.rejects(store.get(item.id), /unreadable.*remove the directory/);
});

// -- paging ---------------------------------------------------------------------------------

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

test("readPage pages by line offset and limit, capped by evidence.readMaxLines", async () => {
  const store = evidence(settingsWith({ evidence: { readMaxLines: 10 } }));
  const item = await store.putText("l.txt", lines(25));
  const first = await store.readPage(item.id, {});
  assert.equal(first.firstLine, 1);
  assert.equal(first.lineCount, 10);
  assert.equal(first.truncated, true);
  assert.ok(first.nextByteOffset !== undefined);
  assert.equal(first.text, lines(10));
  const mid = await store.readPage(item.id, { offset: 12, limit: 3 });
  assert.equal(mid.text, "line 12\nline 13\nline 14\n");
  assert.equal(mid.firstLine, 12);
  // A limit above the cap is clamped.
  assert.equal((await store.readPage(item.id, { limit: 500 })).lineCount, 10);
  const last = await store.readPage(item.id, { offset: 21 });
  assert.equal(last.truncated, false);
  assert.equal(last.nextByteOffset, undefined);
  assert.equal(last.lineCount, 5);
});

test("following nextByteOffset reassembles the whole content with no gap or overlap", async () => {
  const store = evidence(
    settingsWith({ evidence: { readMaxLines: 10, readMaxBytes: 1024, continuationReserve: 0 } }),
  );
  const body = Array.from({ length: 120 }, (_, i) => `row ${i} ${"é".repeat(i % 7)}`).join("\n");
  const item = await store.putText("rows.txt", body);
  let text = "";
  let byteOffset: number | undefined;
  let pages = 0;
  do {
    const page = await store.readPage(item.id, byteOffset === undefined ? {} : { byteOffset });
    text += page.text;
    byteOffset = page.nextByteOffset;
    pages++;
    assert.ok(pages < 100, "paging must terminate");
  } while (byteOffset !== undefined);
  assert.equal(text, body);
  assert.ok(pages > 1);
});

test("a single line over the byte budget is split on a character edge and continues", async () => {
  const store = evidence(
    settingsWith({ evidence: { readMaxBytes: 1024, continuationReserve: 24 } }),
  );
  const body = "é".repeat(2000) + "\nend\n";
  const item = await store.putText("long.txt", body);
  let text = "";
  let byteOffset: number | undefined;
  do {
    const page = await store.readPage(item.id, byteOffset === undefined ? {} : { byteOffset });
    assert.ok(
      Buffer.byteLength(page.text) <= 1000,
      "stays within readMaxBytes - continuationReserve",
    );
    assert.ok(!page.text.includes("�"), "no split character");
    text += page.text;
    byteOffset = page.nextByteOffset;
  } while (byteOffset !== undefined);
  assert.equal(text, body);
});

test("byteOffset reports the line it lands in; bad offsets are explained", async () => {
  const store = evidence();
  const item = await store.putText("l.txt", lines(5));
  const page = await store.readPage(item.id, { byteOffset: Buffer.byteLength("line 1\nline 2\n") });
  assert.equal(page.firstLine, 3);
  assert.ok(page.text.startsWith("line 3"));
  await assert.rejects(
    store.readPage(item.id, { byteOffset: 9999 }),
    /outside the evidence.*nextByteOffset/,
  );
  await assert.rejects(
    store.readPage(item.id, { offset: 99 }),
    /past the last line.*smaller offset/,
  );
  await assert.rejects(store.readPage(item.id, { offset: 0 }), /offset must be a positive/);
  await assert.rejects(store.readPage(item.id, { limit: 0 }), /limit must be at least 1/);
});

test("a byteOffset inside a UTF-8 character is rejected; one on a boundary reads cleanly", async () => {
  const store = evidence();
  const item = await store.putText("u.txt", "aé€b\n");
  // Bytes: a(0) é(1,2) €(3,4,5) b(6) \n(7).
  for (const inside of [2, 4, 5])
    await assert.rejects(
      store.readPage(item.id, { byteOffset: inside }),
      /byteOffset \d+ falls inside a multi-byte UTF-8 character.*nextByteOffset/,
    );
  assert.equal((await store.readPage(item.id, { byteOffset: 3 })).text, "€b\n");
  assert.equal((await store.readPage(item.id, { byteOffset: 8 })).text, "");
});

test("an empty file reads as an empty untruncated page", async () => {
  const store = evidence();
  const item = await store.putText("empty.txt", "");
  const page = await store.readPage(item.id, {});
  assert.deepEqual([page.text, page.lineCount, page.truncated], ["", 0, false]);
});

// -- result refs -----------------------------------------------------------------------------

test("result refs parse and format, rejecting anything malformed", () => {
  assert.deepEqual(parseResultRef("result:scout#3"), { label: "scout", index: 3 });
  assert.equal(formatResultRef("scout", 3), "result:scout#3");
  assert.equal(canonicalResultRef("scope", "scout", 3), "scope/scout#3");
  for (const bad of [
    "result:scout#0",
    "result:scout#",
    "result:Scout#1",
    "result:#1",
    "scout#1",
    "result:scout#01",
    "result:scout#1x",
    "result:scout#99999999999999999999",
  ])
    assert.equal(parseResultRef(bad), undefined, bad);
});

test("resolveResultRef finds the result by its sequence number within the scope", async () => {
  const mb = ws.store.locate("scope-session", "worker");
  await ws.store.append(mb, "result", result(1, uuid(100), "first"));
  await ws.store.append(mb, "result", result(2, uuid(101), "second"));
  assert.equal(
    resolveResultRef(ws.store, "scope-session", "result:worker#2")?.record.text,
    "second",
  );
  assert.equal(
    resolveResultRef(ws.store, "scope-session", "result:worker#1")?.record.text,
    "first",
  );
  assert.equal(resolveResultRef(ws.store, "scope-session", "result:worker#3"), undefined);
  assert.equal(resolveResultRef(ws.store, "other-scope", "result:worker#1"), undefined);
  assert.equal(resolveResultRef(ws.store, "scope-session", "result:ghost#1"), undefined);
  assert.equal(resolveResultRef(ws.store, "scope-session", "not-a-ref"), undefined);
});

test("get and readPage resolve result refs through the injected source", async () => {
  const mb = ws.store.locate("scope-session", "worker");
  await ws.store.append(mb, "result", result(1, uuid(100), lines(30)));
  await ws.store.append(mb, "request", request(2));
  const store = evidence(ws.settings, (ref) => {
    const stored = resolveResultRef(ws.store, "scope-session", ref);
    return stored?.record.text === undefined
      ? undefined
      : { text: stored.record.text, createdAt: stored.record.createdAt };
  });
  const item = await store.get("result:worker#1");
  assert.equal(item?.id, "result:worker#1");
  assert.equal(item?.bytes, Buffer.byteLength(lines(30)));
  const page = await store.readPage("result:worker#1", { offset: 29 });
  assert.equal(page.text, "line 29\nline 30\n");
  assert.equal(await store.get("result:worker#9"), undefined);
  await assert.rejects(store.readPage("result:worker#9", {}), /was not found/);
  // Without a source the ref is just an unknown id.
  assert.equal(await evidence().get("result:worker#1"), undefined);
});

// -- collect ---------------------------------------------------------------------------------

test("collect removes unreferenced snapshots older than the cutoff and keeps the rest", async () => {
  const store: EvidenceStore = evidence();
  const old = await store.putText("old.txt", "o");
  const oldReferenced = await store.putText("kept.txt", "k");
  ws.clock.advance(10_000);
  const fresh = await store.putText("fresh.txt", "f");
  const cutoff = ws.clock.now() - 1;
  const report = await store.collect(cutoff, new Set([oldReferenced.id]));
  assert.deepEqual(report.removed, [old.id]);
  assert.equal(await store.get(old.id), undefined);
  assert.ok(await store.get(oldReferenced.id));
  assert.ok(await store.get(fresh.id));
  assert.deepEqual((await store.collect(cutoff, new Set([oldReferenced.id]))).removed, []);
});

test("collect on a missing root is a no-op and ignores foreign directories", async () => {
  const store = evidence();
  assert.deepEqual(await store.collect(Number.MAX_SAFE_INTEGER, new Set()), { removed: [] });
  mkdirSync(join(dir, "evidence", "not-an-id"), { recursive: true });
  assert.deepEqual(await store.collect(Number.MAX_SAFE_INTEGER, new Set()), { removed: [] });
  assert.equal(existsSync(join(dir, "evidence", "not-an-id")), true);
});

test("collect removes an unfinished snapshot (no meta) once it is older than the cutoff", async () => {
  const store = evidence();
  const orphan = join(dir, "evidence", uuid(555));
  mkdirSync(orphan, { recursive: true });
  writeFileSync(join(orphan, "content"), "half");
  const old = new Date(0);
  utimesSync(orphan, old, old);
  assert.deepEqual((await store.collect(1000, new Set())).removed, [uuid(555)]);
  assert.equal(existsSync(orphan), false);
});

test("collect refuses a symlinked snapshot directory and never deletes through it", async () => {
  const warnings: string[] = [];
  const store = new FileEvidenceStore({
    root: join(dir, "evidence"),
    settings: () => ws.settings,
    clock: ws.clock,
    ids: new FakeIds(),
    logger: { debug() {}, info() {}, error() {}, warn: (message) => void warnings.push(message) },
  });
  const outside = join(dir, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "precious");
  mkdirSync(join(dir, "evidence"), { recursive: true });
  const link = join(dir, "evidence", uuid(777));
  symlinkSync(outside, link);
  assert.deepEqual((await store.collect(Number.MAX_SAFE_INTEGER, new Set())).removed, []);
  assert.equal(existsSync(join(outside, "keep.txt")), true);
  assert.equal(existsSync(link), true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /symbolic link or resolves outside.*remove it by hand/);
});

test("collect resolves the root once: a symlinked root still collects real snapshots", async () => {
  const real = join(dir, "real-evidence");
  mkdirSync(real);
  symlinkSync(real, join(dir, "evidence"));
  const store = evidence();
  const item = await store.putText("a.txt", "a");
  assert.equal(existsSync(join(real, item.id)), true);
  assert.deepEqual((await store.collect(Number.MAX_SAFE_INTEGER, new Set())).removed, [item.id]);
});

test("collect sweeps stale temp files from kept snapshots but not fresh ones", async () => {
  const store = evidence();
  const item = await store.putText("a.txt", "a");
  const directory = join(dir, "evidence", item.id);
  const stale = join(directory, ".content.old.tmp");
  const fresh = join(directory, ".content.new.tmp");
  writeFileSync(stale, "x");
  writeFileSync(fresh, "x");
  const ancient = new Date(1000);
  utimesSync(stale, ancient, ancient);
  // Referenced, so the snapshot itself stays; only the debris older than the cutoff goes.
  await store.collect(Date.now() - 60_000, new Set([item.id]));
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(fresh), true);
  assert.equal(existsSync(join(directory, "content")), true);
});

/** Counts event-loop turns until `stop`; a walk made only of synchronous calls lets none through. */
function countTurns() {
  let turns = 0;
  let running = true;
  const spin = () => {
    if (!running) return;
    turns++;
    setImmediate(spin);
  };
  setImmediate(spin);
  return {
    stop: () => {
      running = false;
      return turns;
    },
  };
}

test("collect and trim return to the event loop between snapshots and stop on abort", async () => {
  const store = evidence();
  for (let n = 0; n < 10; n++) await store.putText(`f${n}.txt`, `content ${n}`);
  const collecting = countTurns();
  let collectTurns: number;
  try {
    await store.collect(0, new Set());
  } finally {
    collectTurns = collecting.stop();
  }
  const trimming = countTurns();
  let trimTurns: number;
  try {
    await store.trim(Number.MAX_SAFE_INTEGER, plan());
  } finally {
    trimTurns = trimming.stop();
  }
  assert.ok(
    collectTurns >= 10,
    `collect let the event loop run ${collectTurns} times over 10 snapshots`,
  );
  assert.ok(trimTurns >= 10, `trim let the event loop run ${trimTurns} times over 10 snapshots`);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(store.collect(0, new Set(), controller.signal), { name: "AbortError" });
  await assert.rejects(store.trim(0, plan(), controller.signal), { name: "AbortError" });
});

// `keepNewerThan` defaults to an infinite cutoff, so nothing counts as young and tests of the removal order see every snapshot.
const plan = (
  keep: string[] = [],
  settledAt: [string, number][] = [],
  keepNewerThan = Number.POSITIVE_INFINITY,
) => ({
  protected: new Set(keep),
  settledAt: new Map(settledAt),
  keepNewerThan,
});

test("trim removes the oldest unreferenced snapshots until the total fits, and reports what is left", async () => {
  const store = evidence();
  const a = await store.putText("a.txt", "x".repeat(1000));
  ws.clock.advance(1);
  const b = await store.putText("b.txt", "x".repeat(1000));
  ws.clock.advance(1);
  const c = await store.putText("c.txt", "x".repeat(1000));
  // Negative control: a cap above the total removes nothing.
  const same = await store.trim(1_000_000, plan());
  assert.deepEqual(same.removed, []);
  assert.ok(same.bytes >= 3000);
  const trimmed = await store.trim(same.bytes - 1, plan());
  assert.deepEqual(trimmed.removed, [a.id], "only the oldest, then it fits");
  assert.ok(trimmed.bytes <= same.bytes - 1);
  assert.equal(await store.get(a.id), undefined);
  assert.ok(await store.get(b.id));
  assert.ok(await store.get(c.id));
});

test("trim never removes a referenced snapshot and reports the bytes still over the cap", async () => {
  const store = evidence();
  const a = await store.putText("a.txt", "x".repeat(1000));
  ws.clock.advance(1);
  const b = await store.putText("b.txt", "x".repeat(1000));
  const trimmed = await store.trim(1, plan([a.id]));
  assert.deepEqual(trimmed.removed, [b.id]);
  assert.ok(await store.get(a.id));
  assert.ok(trimmed.bytes > 1, "still over the cap: the caller reports it");
});

test("trim of a missing evidence root removes nothing", async () => {
  assert.deepEqual(await evidence().trim(0, plan()), { removed: [], bytes: 0 });
});

test("trim keeps an unreferenced snapshot younger than keepNewerThan, since its record may be about to land", async () => {
  const store = evidence();
  const old = await store.putText("old", "x".repeat(1000));
  ws.clock.advance(10);
  const young = await store.putText("young", "x".repeat(1000));
  const cutoff = ws.clock.now() - 5; // old is before it, young after
  const trimmed = await store.trim(1, plan([], [], cutoff));
  assert.deepEqual(trimmed.removed, [old.id], "only the one older than the cutoff goes");
  assert.ok(await store.get(young.id), "the young unnamed one survives even over the cap");
  assert.ok(trimmed.bytes > 1);
});

test("trim removes a young snapshot once a record names it and its mailbox settled", async () => {
  const store = evidence();
  const settled = await store.putText("s", "x".repeat(1000));
  const trimmed = await store.trim(1, plan([], [[settled.id, 5]], ws.clock.now() - 1000));
  assert.deepEqual(trimmed.removed, [settled.id], "referenced snapshots are not protected by age");
});

test("trim removes unreferenced snapshots older than the cutoff first, then referenced ones by settle time, createdAt breaking ties", async () => {
  const store = evidence();
  const put = async (name: string) => {
    const item = await store.putText(name, "x".repeat(1000));
    ws.clock.advance(1);
    return item;
  };
  const oldSettled = await put("a"); // created first, settled last
  const newSettled = await put("b");
  const unreferenced = await put("c"); // created last, but nothing references it
  const full = await store.trim(1_000_000, plan());
  const one = full.bytes / 3;
  const settledAt: [string, number][] = [
    [oldSettled.id, 900],
    [newSettled.id, 100],
  ];
  const first = await store.trim(full.bytes - one / 2, plan([], settledAt));
  assert.deepEqual(first.removed, [unreferenced.id]);
  const second = await store.trim(first.bytes - one / 2, plan([], settledAt));
  assert.deepEqual(
    second.removed,
    [newSettled.id],
    "settled earliest goes before the older-created one",
  );
  assert.ok(await store.get(oldSettled.id));
});

// -- size index (#205) ------------------------------------------------------------------------

const indexFile = () => join(dir, "evidence", ".size-index.json");
const onDisk = (id: string) =>
  readdirSync(join(dir, "evidence", id)).reduce(
    (sum, name) => sum + statSync(join(dir, "evidence", id, name)).size,
    0,
  );
const truth = (ids: string[]) => ids.reduce((sum, id) => sum + onDisk(id), 0);
const roomy = Number.MAX_SAFE_INTEGER;

/** Counts calls of the promise-based fs functions the sweep uses, by name and path. */
function spyOnFs() {
  const calls: { fn: string; path: string }[] = [];
  const originals = new Map<string, unknown>();
  for (const fn of ["readFile", "readdir", "lstat"] as const) {
    const original = fsp[fn] as (...args: unknown[]) => unknown;
    originals.set(fn, original);
    (fsp as unknown as Record<string, unknown>)[fn] = (path: unknown, ...rest: unknown[]) => {
      calls.push({ fn, path: String(path) });
      return original(path, ...rest);
    };
  }
  syncBuiltinESMExports();
  return {
    calls,
    restore() {
      for (const [fn, original] of originals)
        (fsp as unknown as Record<string, unknown>)[fn] = original;
      syncBuiltinESMExports();
    },
  };
}

test("trim keeps sizes in an index: the next pass reads no meta and lists no snapshot directory", async () => {
  const store = evidence();
  const ids = [];
  for (let n = 0; n < 5; n++) ids.push((await store.putText(`f${n}.txt`, `content ${n}`)).id);
  const first = await store.trim(roomy, plan());
  assert.equal(first.bytes, truth(ids));
  assert.equal(existsSync(indexFile()), true, "the pass wrote the index");
  const spy = spyOnFs();
  try {
    const second = await store.trim(roomy, plan());
    assert.equal(second.bytes, first.bytes);
  } finally {
    spy.restore();
  }
  const root = join(dir, "evidence");
  const inside = spy.calls.filter((c) => c.path.startsWith(root + "/") && c.path !== indexFile());
  assert.deepEqual(
    inside.filter((c) => c.fn !== "lstat"),
    [],
    "no meta read and no snapshot listing: only one lstat per snapshot",
  );
  assert.equal(inside.filter((c) => c.fn === "lstat").length, ids.length);
});

test("trim after a crash: a missing, garbled or lying index never changes the result", async () => {
  const store = evidence();
  const ids = [];
  for (let n = 0; n < 4; n++)
    ids.push((await store.putText(`f${n}.txt`, `content ${n}`.repeat(n + 1))).id);
  const expected = truth(ids);
  await store.trim(roomy, plan());
  const good = readFileSync(indexFile(), "utf8");
  const versions: [string, string | undefined][] = [
    ["missing", undefined],
    ["empty file", ""],
    ["not JSON", "{ half a wri"],
    ["JSON of the wrong shape", "[1, 2, 3]"],
    ["another version", JSON.stringify({ v: 99, entries: {} })],
    [
      "malformed entries",
      JSON.stringify({
        v: 1,
        entries: Object.fromEntries(
          ids.map((id, n) => [
            id,
            [
              [
                [-1, 5, 5],
                ["x", 5, 5],
                [1, null, 5],
                [1, 5],
              ][n],
            ],
          ]),
        ),
      }),
    ],
    [
      "sizes that no longer match their directories",
      JSON.stringify({
        v: 1,
        entries: Object.fromEntries(ids.map((id) => [id, [1, 999_999, 5]])),
      }),
    ],
  ];
  for (const [label, content] of versions) {
    if (content === undefined) rmSync(indexFile());
    else writeFileSync(indexFile(), content);
    assert.equal((await store.trim(roomy, plan())).bytes, expected, label);
    assert.equal(readFileSync(indexFile(), "utf8"), good, `${label}: rebuilt`);
  }
});

test("a snapshot changed behind the index's back is measured again (its directory mtime moved)", async () => {
  const store = evidence();
  const item = await store.putText("a.txt", "a");
  const before = (await store.trim(roomy, plan())).bytes;
  writeFileSync(join(dir, "evidence", item.id, "extra"), "x".repeat(500));
  const later = new Date(Date.now() + 5000);
  utimesSync(join(dir, "evidence", item.id), later, later);
  assert.equal((await store.trim(roomy, plan())).bytes, before + 500);
});

test("a snapshot deleted behind the index's back is dropped from the total and from the index", async () => {
  const store = evidence();
  const [a, b] = [await store.putText("a.txt", "aaa"), await store.putText("b.txt", "bbb")];
  await store.trim(roomy, plan());
  rmSync(join(dir, "evidence", a.id), { recursive: true });
  assert.equal((await store.trim(roomy, plan())).bytes, truth([b.id]));
  const entries = JSON.parse(readFileSync(indexFile(), "utf8")).entries;
  assert.deepEqual(Object.keys(entries), [b.id]);
});

test("an unfinished snapshot is not cached: its meta, once written, decides its age", async () => {
  const store = evidence();
  const id = uuid(900);
  const directory = join(dir, "evidence", id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "content"), "partial");
  // Young by its mtime, so a trim that keeps newer snapshots leaves it alone.
  const keep = plan([], [], 1000);
  assert.deepEqual((await store.trim(0, { ...keep, keepNewerThan: 1000 })).removed, []);
  assert.equal(
    existsSync(indexFile()) && id in JSON.parse(readFileSync(indexFile(), "utf8")).entries,
    false,
  );
  writeFileSync(
    join(directory, "meta.json"),
    JSON.stringify({ id, name: "a.txt", sha256: "0".repeat(64), bytes: 7, createdAt: 1 }),
  );
  assert.deepEqual(
    (await store.trim(0, keep)).removed,
    [id],
    "created at 1, older than the cutoff",
  );
});

test("collect sweeps the index's own stale temp file and keeps the index", async () => {
  const store = evidence();
  const item = await store.putText("a.txt", "a");
  await store.trim(roomy, plan());
  const debris = join(dir, "evidence", `.size-index.json.${randomUUID()}.tmp`);
  writeFileSync(debris, "half");
  utimesSync(debris, new Date(1000), new Date(1000));
  await store.collect(Date.now(), new Set([item.id]));
  assert.equal(existsSync(debris), false);
  assert.equal(existsSync(indexFile()), true);
});

// -- references re-read before removal (#204) -------------------------------------------------

test("collect asks again before removing and spares what a record has named since; no answer removes nothing", async () => {
  const store = evidence();
  const [a, b] = [await store.putText("a.txt", "a"), await store.putText("b.txt", "b")];
  const none = new Set<string>();
  const fresh =
    (...ids: string[]) =>
    async () => ({ referenced: new Set(ids), protected: new Set(ids) });
  assert.deepEqual(
    (await store.collect(Number.MAX_SAFE_INTEGER, none, undefined, fresh(a.id))).removed,
    [b.id],
    "a was named after the first read",
  );
  assert.deepEqual(
    (await store.collect(Number.MAX_SAFE_INTEGER, none, undefined, async () => undefined)).removed,
    [],
    "unreadable mailboxes: fail closed",
  );
  assert.deepEqual(
    (await store.collect(Number.MAX_SAFE_INTEGER, none, undefined, fresh())).removed,
    [a.id],
    "control: nothing newly named, so it goes",
  );
});

test("trim asks again before removing: newly protected or newly named snapshots stay, and the total says so", async () => {
  const store = evidence();
  const [a, b, c] = [
    await store.putText("a.txt", "aaaa"),
    await store.putText("b.txt", "bbbb"),
    await store.putText("c.txt", "cccc"),
  ];
  const before = (await store.trim(roomy, plan())).bytes;
  const fresh = (referenced: string[], prot: string[]) => async () => ({
    referenced: new Set(referenced),
    protected: new Set(prot),
  });
  const sizeOfC = onDisk(c.id);
  const trimmed = await store.trim(0, plan(), undefined, fresh([a.id], [b.id]));
  assert.deepEqual(
    trimmed.removed,
    [c.id],
    "a is newly named and unreferenced before; b is newly protected",
  );
  assert.equal(trimmed.bytes, before - sizeOfC, "the total counts what was kept");
  assert.deepEqual((await store.trim(0, plan(), undefined, async () => undefined)).removed, []);
});
