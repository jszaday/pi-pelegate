// What explains a missing notice (#281). The shadow's rule (`explainsMiss`) moved here from the
// shadow unchanged and is covered by the shadow's tests, the death proof (#291) included; these
// cover where the alert's rule (`writerFailedOrDied`) differs from it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { journalDir, writeRegistry, HOST } from "../../test/support/journal-shadow-fixtures.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { RegistryAttribution } from "./journal-attribution.ts";
import { journalSeriesLockPath } from "./journal-notifier.ts";

function setup(t: test.TestContext) {
  const dir = journalDir(t);
  const settings = settingsWith();
  const attribution = new RegistryAttribution({
    journalDir: dir,
    locksDir: join(dirname(dir), "locks"),
    hostId: HOST,
    settings: () => settings,
  });
  return { dir, settings, attribution };
}

const AT = 1_700_000_000_000;

// The #281 review: the drop count is cumulative for a writer's life, so one old drop would excuse
// every later miss. Mutation: writerFailedOrDied reading drops as explainsMiss does. Fails below.
test("a writer's reported drops excuse no miss for the alert; they still do for the shadow", (t) => {
  const { dir, attribution } = setup(t);
  writeRegistry(dir, "busy", { refreshedAt: AT, dropped: 1, pid: 31 }, "host-b");
  assert.equal(attribution.writerFailedOrDied(AT), false);
  assert.equal(attribution.explainsMiss(AT), true, "the shadow's cumulative rule");
});

// Mutation: the failing state not read. Fails below.
test("a failing writer excuses a miss", (t) => {
  const { dir, attribution } = setup(t);
  writeRegistry(dir, "failing", { refreshedAt: AT, dropped: 0, state: "failing" }, "host-b");
  assert.equal(attribution.writerFailedOrDied(AT), true);
});

// A change made early in a reconcile interval is judged up to an interval and a grace later, so a
// record counts when it was fresh at the interval's start. Mutation: freshness judged at the
// latest record time or without a bound (the stale record counts). Fails below.
test("a record counts when it was fresh at the start of the interval, or later", (t) => {
  const { dir, settings, attribution } = setup(t);
  const { registryStaleMs } = settings.journal;
  writeRegistry(dir, "edge", { refreshedAt: AT - registryStaleMs, dropped: 0, state: "failing" });
  assert.equal(attribution.writerFailedOrDied(AT), true, "fresh at the interval's start");
  writeRegistry(dir, "edge", {
    refreshedAt: AT - registryStaleMs - 1,
    dropped: 0,
    state: "failing",
  });
  assert.equal(attribution.writerFailedOrDied(AT), false, "stale already then");
  writeRegistry(dir, "edge", { refreshedAt: AT + 1, dropped: 0, state: "failing" });
  assert.equal(attribution.writerFailedOrDied(AT), true, "refreshed since");
});

// The death proof as the alert reads it: a record fresh at the interval's start whose series lock
// names a process that is gone. Mutation: the death proof skipped for the alert. Fails below.
test("a writer of this host proven dead by its series lock excuses a miss", (t) => {
  const { dir, attribution } = setup(t);
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(pid, "spawned a short-lived process");
  const runId = randomUUID();
  writeRegistry(dir, "s1", { refreshedAt: AT, dropped: 0, runId, pid });
  assert.equal(attribution.writerFailedOrDied(AT), false, "no lock: no proof");
  const id = randomUUID();
  const lock = journalSeriesLockPath(join(dirname(dir), "locks"), HOST, "s1");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, `${pid}-${id}`), JSON.stringify({ pid, id, runId, hostId: HOST }));
  assert.equal(attribution.writerFailedOrDied(AT), true);
});

test("an absent registry reads as nothing, and nothing throws", (t) => {
  const settings = settingsWith();
  const attribution = new RegistryAttribution({
    journalDir: join(journalDir(t), "missing"),
    locksDir: "/nonexistent/locks",
    hostId: HOST,
    settings: () => settings,
  });
  assert.equal(attribution.explainsMiss(0), false);
  assert.equal(attribution.writerFailedOrDied(0), false);
});
