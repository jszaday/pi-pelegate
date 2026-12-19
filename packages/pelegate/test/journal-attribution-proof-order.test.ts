// The cost order of the death proof (#291) in the alert's rule: a writer's series lock is read only
// when no failing writer already explains the miss. Lock reads go through lock.ts's own file
// system, not the attribution's injectable one, so this file counts them by mocking that module.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mock, test, type TestContext } from "node:test";
import { nodeJournalFs } from "../src/journal/fs.ts";
import { wrapFs } from "./support/journal-fixtures.ts";
import { HOST, journalDir, writeRegistry } from "./support/journal-series-fixtures.ts";
import { settingsWith } from "./support/store-fixtures.ts";

const lockUrl = new URL("../src/store/lock.ts", import.meta.url).href;
const real = (await import(lockUrl)) as typeof import("../src/store/lock.ts");
let lockReads = 0;
mock.module(lockUrl, {
  namedExports: {
    ...real,
    readJournalLockStatus: (...args: Parameters<typeof real.readJournalLockStatus>) => {
      lockReads++;
      return real.readJournalLockStatus(...args);
    },
  },
});
const { RegistryAttribution } = await import("../src/store/journal-attribution.ts");
const { journalSeriesLockPath } = await import("../src/store/journal-notifier.ts");

const AT = 1_700_000_000_000;
const RUN = "0b7c3f9e-4d2a-4c1b-9e8f-1a2b3c4d5e6f";

/** An attribution of HOST whose registry listings put `first` before the other records. */
function build(dir: string, first: string) {
  const settings = settingsWith();
  const fs = wrapFs({
    list: (path) =>
      nodeJournalFs.list(path).sort((a, b) => (a === first ? -1 : b === first ? 1 : 0)),
  });
  return new RegistryAttribution({
    journalDir: dir,
    locksDir: join(dirname(dir), "locks"),
    hostId: HOST,
    settings: () => settings,
    fs,
  });
}

/** A registry record of HOST with no drops whose series lock names a process that has exited. */
function deadWriter(dir: string, series: string): void {
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(pid);
  writeRegistry(dir, series, { refreshedAt: AT, dropped: 0, runId: RUN, pid });
  const id = randomUUID();
  const lock = journalSeriesLockPath(join(dirname(dir), "locks"), HOST, series);
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, `${pid}-${id}`), JSON.stringify({ pid, id, runId: RUN, hostId: HOST }));
}

// Mutation: the death proof tried inside the first loop, record by record. Fails below.
test("a failing writer settles a miss before any writer's lock is read, even when listed after it", (t: TestContext) => {
  const dir = journalDir(t);
  const attribution = build(dir, "dead.json");
  deadWriter(dir, "dead");
  writeRegistry(dir, "failing", { refreshedAt: AT, dropped: 0, state: "failing" });
  lockReads = 0;
  assert.equal(attribution.writerFailedOrDied(AT), true);
  assert.equal(lockReads, 0, "the failing writer explained it: no lock was read");
  rmSync(join(dir, "registry", HOST, "failing.json"));
  assert.equal(attribution.writerFailedOrDied(AT), true, "then the dead writer explains it");
  assert.equal(lockReads, 1, "with one lock read");
});
