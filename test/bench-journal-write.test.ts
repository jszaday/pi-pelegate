// Smoke checks of the journal write-path bench scenarios (#254), one bench child per test and the smallest
// workload (--smoke), so the file stays well inside the suite's per-file timeout. The none/real/fsync
// comparison, the full-size runs and the fsync negative control that shows the timing gate can trip are
// the bench scripts' job (`npm run bench`, with PELEGATE_BENCH_JOURNAL=none|real|fsync), not the fast suite's.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { openJournalWriteWorld } from "../scripts/bench/journal-write-world.ts";
import { SMOKE_BURST_SIZE, timeBurst } from "../scripts/bench/scenarios/journal-write-burst.ts";
import { Meter } from "../scripts/bench/status-world.ts";
import { perUnit, type ScenarioRun } from "../scripts/bench/verdict.ts";
import { readJournal } from "../packages/pelegate/test/support/journal-notices.ts";

const repo = join(import.meta.dirname, "..");
const childScript = join(repo, "scripts/bench/child.ts");

async function run(scenario: string, mode: string): Promise<ScenarioRun> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [childScript, "--scenario", scenario, "--tree", repo, "--smoke"],
    {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PELEGATE_BENCH_JOURNAL: mode },
    },
  );
  const line = stdout.split("\n").find((l) => l.startsWith("BENCH_RESULT "));
  assert.ok(line, `${scenario}/${mode}: no BENCH_RESULT line\n${stdout}`);
  const out = JSON.parse(line.slice("BENCH_RESULT ".length));
  assert.equal(out.ok, true, `${scenario}/${mode} failed:\n${out.error}`);
  assert.equal(out.result.skipped, undefined, `${scenario}/${mode} skipped: ${out.result.skipped}`);
  return out.result as ScenarioRun;
}

// Per unit, the baseline write path does 1 writeSync per append and 0 per state write (journal-write-world
// in mode none); the real notifier adds exactly one buffered write per write and the scenario itself
// throws when the notices written differ from the writes made.
for (const [scenario, writes] of [
  ["journal-write-append", 2],
  ["journal-write-state", 1],
] as const) {
  test(`${scenario}: with the notifier a write is its own writes plus one notice write`, async () => {
    const real = await run(scenario, "real");
    assert.equal(perUnit(real).writeSync, writes);
  });
}

test("journal-first-write opens the series: its header segment is linked and fsynced", async () => {
  const real = await run("journal-first-write", "real");
  assert.ok((perUnit(real).linkSync ?? 0) >= 1, "the header segment is linked into place");
});

test("journal-write-burst: every write of the burst is announced, one buffered write per notice", async () => {
  const real = await run("journal-write-burst", "real");
  // appends (1 writeSync each) + 2 notices per append/state pair
  assert.equal(perUnit(real).writeSync, 3 * SMOKE_BURST_SIZE);
});

test("the world announces each append and state write once, in call order (FIFO)", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "pelegate-bench-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const world = await openJournalWriteWorld(repo, data);
  assert.ok(!("skipped" in world), JSON.stringify(world));
  t.after(() => world.close());
  const calls: string[] = [];
  for (let i = 1; i <= 3; i++) {
    await world.store.append(world.mailbox, "request", world.fixtures.request(i));
    calls.push("record");
    world.store.writeState(
      world.mailbox,
      world.fixtures.agentState({ updatedAt: 1700000000000 + i }),
    );
    calls.push("state");
  }
  world.drain();
  assert.equal(world.written(), 2 * 3, "two notices per append/state pair");
  const kinds = readJournal(data).flatMap((series) => series.notices.map((n) => n.kind));
  assert.deepEqual(kinds, calls, "notices are in the order of the writes");
});

/**
 * A tree of symlinks to this repository's production files, with store/journal-notifier.ts replaced
 * by `notifier` (or left out when undefined), so the world's tree check can be driven both ways.
 */
function fakeTree(notifier: string | undefined): string {
  const tree = mkdtempSync(join(tmpdir(), "pelegate-bench-tree-"));
  const src = join(tree, "packages/pelegate/src");
  mkdirSync(src, { recursive: true });
  symlinkSync(join(repo, "packages/pelegate/test"), join(tree, "packages/pelegate/test"));
  for (const entry of readdirSync(join(repo, "packages/pelegate/src")))
    if (entry !== "store")
      symlinkSync(join(repo, "packages/pelegate/src", entry), join(src, entry));
  mkdirSync(join(src, "store"));
  for (const file of readdirSync(join(repo, "packages/pelegate/src/store")))
    if (file !== "journal-notifier.ts")
      symlinkSync(join(repo, "packages/pelegate/src/store", file), join(src, "store", file));
  if (notifier !== undefined) writeFileSync(join(src, "store/journal-notifier.ts"), notifier);
  return tree;
}

test("a tree whose notifier import is broken fails the world instead of running as the baseline", async (t) => {
  const tree = fakeTree('import "./does-not-exist.ts";\nexport const createJournalNotifier = 0;\n');
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  const data = mkdtempSync(join(tmpdir(), "pelegate-bench-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await assert.rejects(
    openJournalWriteWorld(tree, data),
    /journal-notifier\.ts.*could not be loaded/,
  );
});

test("a tree that has no notifier file is the baseline: no notifier, none expected (negative control)", async (t) => {
  const tree = fakeTree(undefined);
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  const data = mkdtempSync(join(tmpdir(), "pelegate-bench-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const world = await openJournalWriteWorld(tree, data);
  assert.ok(!("skipped" in world), JSON.stringify(world));
  assert.equal(world.announcing, false);
  assert.equal(world.expectAnnouncing, false);
  world.close();
});

test("the world's store write only enqueues: no notice is written until drain, which then writes it", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "pelegate-bench-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const world = await openJournalWriteWorld(repo, data);
  assert.ok(!("skipped" in world), JSON.stringify(world));
  t.after(() => world.close());
  world.store.writeState(world.mailbox, world.fixtures.agentState());
  assert.equal(world.written(), 0, "the timed store write carries no journal append");
  world.drain();
  assert.equal(world.written(), 1, "the drain, outside the timed section, writes it");
});

test("journal-write-burst: the timed section includes the drain", async () => {
  const delay = 40;
  const fake = (drainMs: number) => ({
    store: { append: async () => undefined, writeState: () => undefined },
    mailbox: "m",
    fixtures: { request: () => ({}), agentState: () => ({}) },
    drain: () => {
      const until = performance.now() + drainMs;
      while (performance.now() < until);
    },
  });
  const slow = new Meter({ snapshot: () => ({}) } as never);
  await timeBurst(fake(delay) as never, slow, 4, 1);
  assert.ok(
    slow.wallMs >= delay,
    `the drain's ${delay} ms is inside the timed section: ${slow.wallMs}`,
  );
  const fast = new Meter({ snapshot: () => ({}) } as never);
  await timeBurst(fake(0) as never, fast, 4, 1);
  assert.ok(fast.wallMs < delay, "negative control: without a slow drain the burst is quick");
});
