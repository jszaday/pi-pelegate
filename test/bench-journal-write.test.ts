// The journal write-path scenarios (#254) are the gate of design 12.6: `shadow` may be the default
// only if the notice costs no more than the larger of 5 percent and twice the run-to-run spread. A
// gate that cannot trip proves nothing, so this drives the scenarios in the three modes and checks
// that the counters tell them apart: the real notifier adds one write per write and no fsync, and the
// negative control (an fsync per notice) adds one fsync per write, which the verdict flags.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { openJournalWriteWorld } from "../scripts/bench/journal-write-world.ts";
import { timeBurst } from "../scripts/bench/scenarios/journal-write-burst.ts";
import { Meter } from "../scripts/bench/status-world.ts";
import { compare, perUnit, type ScenarioRun } from "../scripts/bench/verdict.ts";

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

for (const scenario of ["journal-write-append", "journal-write-state"]) {
  test(`${scenario}: the notice is one write and no fsync, and an fsync per notice is flagged`, async () => {
    const [none, real, fsync] = await Promise.all([
      run(scenario, "none"),
      run(scenario, "real"),
      run(scenario, "fsync"),
    ]);
    const n = perUnit(none);
    const r = perUnit(real);
    const f = perUnit(fsync);
    assert.equal(
      (r.writeSync ?? 0) - (n.writeSync ?? 0),
      1,
      "the real notifier adds exactly one write per write",
    );
    assert.equal(r.fsyncSync ?? 0, n.fsyncSync ?? 0, "and no fsync: the journal is advisory");
    assert.equal(
      (f.fsyncSync ?? 0) - (n.fsyncSync ?? 0),
      1,
      "the control adds exactly one fsync per write",
    );
    const verdict = (a: ScenarioRun, b: ScenarioRun) =>
      compare(a, b).find((row) => row.counter === "fsyncSync")!.verdict;
    assert.equal(verdict(none, real), "ok", "the real notifier passes the fsync check");
    assert.equal(verdict(none, fsync), "REGRESSION", "the negative control trips it");
  });
}

test("journal-first-write opens the series: its migration, lock and header are counted, and the baseline has none of them", async () => {
  const [none, real] = await Promise.all([
    run("journal-first-write", "none"),
    run("journal-first-write", "real"),
  ]);
  assert.ok((perUnit(real).linkSync ?? 0) >= 1, "the header segment is linked into place");
  assert.equal(perUnit(none).linkSync ?? 0, 0);
  assert.ok(
    perUnit(real).fsyncSync! > perUnit(none).fsyncSync!,
    "the open fsyncs its marker and header",
  );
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

test("journal-write-burst: the timed section includes the drain, and real mode writes two notices per write pair", async () => {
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
  const none = await run("journal-write-burst", "none");
  const real = await run("journal-write-burst", "real");
  const fsync = await run("journal-write-burst", "fsync");
  assert.equal(
    (perUnit(real).writeSync ?? 0) - (perUnit(none).writeSync ?? 0),
    128,
    "2 x 64 notices per burst, one write each",
  );
  assert.equal(
    (perUnit(fsync).fsyncSync ?? 0) - (perUnit(none).fsyncSync ?? 0),
    128,
    "the control adds an fsync per notice",
  );
});
