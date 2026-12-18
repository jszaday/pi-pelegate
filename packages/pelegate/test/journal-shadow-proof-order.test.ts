// The cost order of the shadow's death proof (#291): a writer's series lock is read only when no
// gap and no reported drop already explains the miss. Lock reads go through lock.ts's own file
// system, not the shadow's injectable one, so this file counts them by mocking that module.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mock, test, type TestContext } from "node:test";
import { segmentName } from "../src/journal/format.ts";
import { nodeJournalFs } from "../src/journal/fs.ts";
import type { JournalShadow } from "../src/ports/journal-shadow.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { wrapFs } from "./support/journal-fixtures.ts";
import {
  EPOCH,
  HOST,
  journalDir,
  mailboxName,
  notice,
  openSeries,
  writeMarker,
  writeRegistry,
} from "./support/journal-shadow-fixtures.ts";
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
const { createJournalShadow } = await import("../src/store/journal-shadow.ts");
const { journalSeriesLockPath } = await import("../src/store/journal-notifier.ts");

const GRACE = 5000;
const RUN = "0b7c3f9e-4d2a-4c1b-9e8f-1a2b3c4d5e6f";

/** A shadow of HOST whose registry listings put `first` before the other records. */
function build(t: TestContext, dir: string, first: string) {
  const clock = new FakeClock(1700000000000);
  const settings = settingsWith({ journal: { noticeGraceMs: GRACE, mode: "shadow" } });
  const fs = wrapFs({
    list: (path) =>
      nodeJournalFs.list(path).sort((a, b) => (a === first ? -1 : b === first ? 1 : 0)),
  });
  const shadow = createJournalShadow({
    journalDir: dir,
    locksDir: join(dirname(dir), "locks"),
    hostId: HOST,
    settings: () => settings,
    clock,
    fs,
  });
  t.after(() => shadow.close());
  shadow.poll();
  return { shadow, clock };
}

/** A registry record of HOST with no drops whose series lock names a process that has exited. */
function deadWriter(dir: string, series: string, now: number): void {
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(pid);
  writeRegistry(dir, series, { refreshedAt: now, dropped: 0, runId: RUN, pid });
  const id = randomUUID();
  const lock = journalSeriesLockPath(join(dirname(dir), "locks"), HOST, series);
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, `${pid}-${id}`), JSON.stringify({ pid, id, runId: RUN, hostId: HOST }));
}

function miss(shadow: JournalShadow, clock: FakeClock, n: number) {
  shadow.observe([{ mailbox: mailboxName(n), changes: ["record:result"] }]);
  clock.advance(GRACE * 2);
  return shadow.stats();
}

test("a reported drop settles a miss before any writer's lock is read, even when listed after it", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "dead");
  const { shadow, clock } = build(t, dir, "dead.json");
  deadWriter(dir, "dead", clock.now());
  writeRegistry(dir, "dropper", { refreshedAt: clock.now(), dropped: 2 });
  lockReads = 0;
  assert.equal(miss(shadow, clock, 1).unattributed, 1);
  assert.equal(lockReads, 0, "the drops explained it: no lock was read");
  rmSync(join(dir, "registry", HOST, "dropper.json"));
  assert.equal(miss(shadow, clock, 2).unattributed, 2, "then the dead writer explains the next");
  assert.equal(lockReads, 1, "with one lock read");
});

test("a gap seen near a miss settles it before the registry is read", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { shadow, clock } = build(t, dir, "s1.json");
  deadWriter(dir, "s1", clock.now());
  for (let n = 1; n <= 3; n++) w.append(notice(mailboxName(n)));
  // A corrupt run between two valid frames is a gap.
  const file = join(dir, EPOCH, HOST, "s1", segmentName(1));
  const bytes = readFileSync(file);
  const at = Math.floor(bytes.length / 2);
  writeFileSync(
    file,
    Buffer.concat([bytes.subarray(0, at), Buffer.from("garbage!!"), bytes.subarray(at)]),
  );
  shadow.poll();
  assert.ok(shadow.stats().gaps >= 1);
  lockReads = 0;
  assert.equal(miss(shadow, clock, 9).unattributed, 1);
  assert.equal(lockReads, 0, "the gap explained it: no lock was read");
});
