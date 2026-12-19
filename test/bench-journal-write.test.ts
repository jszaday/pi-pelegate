// The world behind the journal write-path bench scenarios (#254), in this process. The scenarios
// themselves, at smoke size with their counts checked, run in test/bench-smoke-journal.test.ts.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openJournalWriteWorld, SLOW_NOTICE_MS } from "../scripts/bench/journal-write-world.ts";
import { timeBurst } from "../scripts/bench/scenarios/journal-write-burst.ts";
import { Meter } from "../scripts/bench/status-world.ts";
import { readJournal } from "../packages/pelegate/test/support/journal-notices.ts";

const repo = join(import.meta.dirname, "..");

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

// The default gate's write-side control (#281): every notice of the "slow" world costs at least
// SLOW_NOTICE_MS more, inside the timed burst. Mutation: the sleep left out of the slow file system.
test("PELEGATE_BENCH_JOURNAL=slow adds SLOW_NOTICE_MS to every notice, inside the timed burst", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "pelegate-bench-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const before = process.env.PELEGATE_BENCH_JOURNAL;
  process.env.PELEGATE_BENCH_JOURNAL = "slow";
  t.after(() => {
    if (before === undefined) delete process.env.PELEGATE_BENCH_JOURNAL;
    else process.env.PELEGATE_BENCH_JOURNAL = before;
  });
  const world = await openJournalWriteWorld(repo, data);
  assert.ok(!("skipped" in world), JSON.stringify(world));
  t.after(() => world.close());
  world.store.writeState(world.mailbox, world.fixtures.agentState());
  world.drain(); // opens the series, untimed
  const meter = new Meter({ snapshot: () => ({}) } as never);
  await timeBurst(world, meter, 1, 1);
  assert.equal(world.written(), 3);
  assert.ok(meter.wallMs >= 2 * SLOW_NOTICE_MS, `two slow notices in ${meter.wallMs} ms`);
});
