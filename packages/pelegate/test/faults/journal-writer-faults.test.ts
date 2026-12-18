// Fault tests for the writer side of the change journal (design section 8, #254): each failure
// leaves the store write intact, raises exactly one issue, makes no journal file-system call until
// journal.retryMs has passed but one refresh of the failed series' registry record per
// journal.registryRefreshMs (#303), and recovery resumes notices on a NEW series.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { MigrationClaim, MigrationLock } from "../../src/journal/migration.ts";
import { KINDS } from "../../src/kinds/registry.ts";
import type { Logger } from "../../src/ports/runtime.ts";
import { createMigrationLock } from "../../src/store/journal-lock.ts";
import {
  createJournalNotifier,
  journalSeriesLockPath,
  type HostResolution,
  type JournalNotifier,
} from "../../src/store/journal-notifier.ts";
import { createJournalShadow } from "../../src/store/journal-shadow.ts";
import { claimProcessLock } from "../../src/store/lock.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { FakeClock } from "../support/fake-clock.ts";
import {
  errno,
  faultyFs,
  readJournal,
  readRegistry,
  type FaultyFs,
} from "../support/journal-notices.ts";
import { agentState, settingsWith } from "../support/store-fixtures.ts";

const HOST = "host-a";
const RETRY_MS = 5000;

let dir: string;
let clock: FakeClock;
let fs: FaultyFs;
let warnings: string[];
let notifier: JournalNotifier;
let store: FileMailboxStore;
let host: HostResolution;
let lockOverride: MigrationLock | undefined;
let journal: Record<string, unknown>;

const logger = (): Logger => ({
  debug() {},
  info() {},
  warn: (m) => void warnings.push(m),
  error() {},
});

function build(extra: Record<string, unknown> = {}) {
  journal = { mode: "shadow", retryMs: RETRY_MS, ...extra };
  const settings = settingsWith({ journal: journal as never });
  notifier = createJournalNotifier({
    dataRoot: dir,
    settings: () => settings,
    clock,
    monotonicNow: () => clock.now(),
    schedule: (fn) => fn(),
    logger: logger(),
    host: () => host,
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
    fs,
    migrationLock: (hostId) =>
      lockOverride ??
      createMigrationLock({
        locksDir: join(dir, "locks"),
        hostId,
        ticketWaitMs: 1000,
      }),
  });
  store = new FileMailboxStore({
    mailboxRoot: join(dir, "mailboxes"),
    peersRoot: join(dir, "peers"),
    locksDir: join(dir, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock,
    notices: notifier,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pelegate-journal-faults-"));
  clock = new FakeClock(1700000000000);
  fs = faultyFs();
  warnings = [];
  host = { ok: true, hostId: HOST, hostname: "alpha" };
  lockOverride = undefined;
});
afterEach(() => {
  notifier.close();
  rmSync(dir, { recursive: true, force: true });
});

const box = () => store.locate("scope-session", "worker");
const write = () => store.writeState(box(), agentState({ updatedAt: clock.now() }));
const notices = () => readJournal(dir).flatMap((s) => s.notices);

test("journal directory unwritable: the store write succeeds, one issue, no fs call in the window, recovery resumes", () => {
  build();
  fs.fail("mkdir", errno("EACCES"), (args) => String(args[0]).includes(`${dir}/journal`));
  write();
  assert.equal(store.readState(box())?.label, "worker", "the store write is intact");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /EACCES/);
  assert.match(warnings[0]!, /journal\.mode to scan/, "names the action");
  assert.equal(notifier.stats().state, "failing");
  assert.equal(notifier.stats().failures, 1);

  fs.reset();
  for (let i = 0; i < 3; i++) write();
  clock.advance(RETRY_MS - 1);
  write();
  assert.deepEqual(fs.calls, [], "no journal file-system call during the retry window");
  assert.equal(warnings.length, 1, "still one issue");
  assert.equal(notifier.stats().dropped, 1 + 4);

  fs.fail("mkdir", null);
  clock.advance(1);
  write();
  assert.equal(notifier.stats().state, "open");
  assert.equal(notices().length, 1, "notices resume");
  assert.equal(warnings.length, 1);
});

test("a failed series keeps its registry record marked failing through the window; recovery removes it and close keeps it as evidence", () => {
  build();
  write();
  assert.equal(readRegistry(dir).length, 1);
  fs.fail("write", errno("ENOSPC"));
  write();
  const failed = readRegistry(dir);
  assert.equal(failed.length, 1, "the failed series is still announced as present");
  assert.equal((failed[0]!.stats as { state: string }).state, "failing");
  assert.ok((failed[0]!.stats as { dropped: number }).dropped >= 1, "its own drop is on record");
  fs.reset();
  clock.advance(RETRY_MS - 1);
  write();
  assert.deepEqual(fs.calls, [], "no file-system call after the one failure-time write");
  fs.fail("write", null);
  clock.advance(1);
  write();
  const recovered = readRegistry(dir);
  assert.equal(recovered.length, 1, "the failed record is gone, the new series' record is there");
  assert.equal((recovered[0]!.stats as { state: string }).state, "open");
  fs.fail("write", errno("ENOSPC"));
  write();
  const again = readRegistry(dir);
  assert.equal(again.length, 1, "a second failure leaves its own failing record");
  assert.equal((again[0]!.stats as { state: string }).state, "failing");
  notifier.close();
  const closed = readRegistry(dir);
  assert.equal(closed.length, 1, "close within journal.registryStaleMs of a drop keeps it (#271)");
  assert.equal(closed[0]!.closedAt, clock.now());
  assert.equal(closed[0]!.refreshedAt, clock.now());
  assert.equal((closed[0]!.stats as { state: string }).state, "off");
});

test("a close whose evidence write fails leaves the failed record as the failure wrote it, never removes it", () => {
  build();
  write();
  fs.fail("write", errno("ENOSPC"));
  write();
  const failedAt = readRegistry(dir)[0]!.refreshedAt;
  clock.advance(1);
  fs.fail("writeFileAtomic", errno("ENOSPC"));
  notifier.close();
  const left = readRegistry(dir);
  assert.equal(left.length, 1, "the failing record is still evidence of the drops");
  assert.equal(left[0]!.closedAt, undefined);
  assert.equal(left[0]!.refreshedAt, failedAt);
  assert.equal((left[0]!.stats as { state: string }).state, "failing");
});

test("an open series whose close-time evidence write fails is removed, not left looking live", () => {
  build();
  write();
  fs.fail("write", errno("ENOSPC"));
  write();
  fs.fail("write", null);
  clock.advance(RETRY_MS);
  write();
  assert.equal(notifier.stats().state, "open");
  fs.fail("writeFileAtomic", errno("ENOSPC"));
  notifier.close();
  assert.deepEqual(readRegistry(dir), []);
});

test("a close with no drop removes every record (negative control)", () => {
  build();
  write();
  notifier.close();
  assert.deepEqual(readRegistry(dir), []);
});

/** Series directories on disk, whatever their contents: `journal/<epoch>/<host>/<series>`. */
function seriesDirs(): string[] {
  const root = join(dir, "journal");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== "registry" && e.name !== "stats")
    .flatMap((epoch) => {
      const host = join(root, epoch.name, HOST);
      return existsSync(host) ? readdirSync(host).map((s) => join(host, s)) : [];
    });
}

test("a series open that fails after its directory exists leaves no orphan directory, over several retry windows", () => {
  build();
  fs.fail("mkdir", errno("EACCES"), (args) => String(args[0]).includes("registry"));
  for (let window = 0; window < 4; window++) {
    write();
    assert.equal(notifier.stats().state, "failing");
    assert.deepEqual(seriesDirs(), [], `window ${window}: the failed series' directory is removed`);
    clock.advance(RETRY_MS);
  }
  assert.equal(warnings.length, 1, "still one issue for the episode");
  fs.fail("mkdir", null);
  write();
  assert.equal(notifier.stats().state, "open");
  assert.equal(seriesDirs().length, 1, "negative control: a healthy open keeps its directory");
});

test("ENOSPC on append: one issue, quiet window, then a NEW series; the old one is abandoned cleanly", () => {
  build();
  write();
  const [first] = readJournal(dir);
  assert.equal(first!.notices.length, 1);
  fs.fail("write", errno("ENOSPC"));
  write();
  assert.equal(store.readState(box())?.label, "worker");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /journal notice write failed/);
  assert.match(warnings[0]!, /ENOSPC/);
  assert.match(warnings[0]!, /free space under the data root or set journal\.mode to scan/);
  assert.equal(notifier.stats().state, "failing");
  assert.deepEqual(
    readRegistry(dir).map((r) => (r.stats as { state: string }).state),
    ["failing"],
    "the abandoned series keeps a presence record marked failing until recovery",
  );
  const oldLock = journalSeriesLockPath(join(dir, "locks"), HOST, first!.series);
  claimProcessLock(oldLock, {
    name: "probe",
    owner: { runId: randomUUID(), hostId: HOST },
  })();

  fs.reset();
  write();
  clock.advance(RETRY_MS - 1);
  write();
  assert.deepEqual(fs.calls, []);

  fs.fail("write", null);
  clock.advance(1);
  write();
  const series = readJournal(dir);
  assert.equal(series.length, 2, "recovery opened a new series");
  assert.notEqual(series[0]!.series, series[1]!.series);
  assert.equal(
    series.find((s) => s.series === first!.series)!.notices.length,
    1,
    "the old one is untouched",
  );
  assert.equal(series.find((s) => s.series !== first!.series)!.notices.length, 1);
  assert.equal(readRegistry(dir).length, 1, "only the new series is present");
  assert.equal(warnings.length, 1);
  assert.deepEqual(notifier.stats(), {
    written: 2,
    dropped: 3,
    failures: 1,
    rotations: 0,
    state: "open",
  });
});

test("a short write that stays short: the frame is retried journal.appendAttempts times, then one issue", () => {
  build({ appendAttempts: 3 });
  write();
  fs.reset();
  fs.fail("write", null);
  const base = fs.write;
  let writes = 0;
  Object.assign(fs, {
    write: (fd: number, data: Uint8Array) => {
      writes++;
      return base(fd, data.subarray(0, 4));
    },
  });
  write();
  assert.equal(writes, 3, "exactly appendAttempts attempts");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /stayed short/);
  assert.equal(notifier.stats().state, "failing");
  assert.equal(store.readState(box())?.label, "worker");
});

test("rotation failing: one issue, notices keep appending to the current segment, rotation resumes when it can", () => {
  build({ segmentMaxBytes: 65536, retainedSegments: 2 });
  fs.fail("link", errno("ENOSPC"), (args) => String(args[1]).endsWith("000000000002.seg"));
  const total = 900;
  for (let i = 0; i < total; i++)
    notifier.announce({
      kind: "record",
      mailbox: box(),
      recordKind: "to-child",
      seq: i + 1,
    });
  assert.equal(notifier.stats().state, "open", "a rotation failure never fails the series");
  assert.equal(warnings.length, 1, "one issue for the whole episode");
  assert.match(warnings[0]!, /could not start segment/);
  const [series] = readJournal(dir);
  assert.deepEqual(series!.segments, [1], "still on the first segment");
  assert.ok(series!.notices.length >= total);
  fs.fail("link", null);
  clock.advance(RETRY_MS);
  for (let i = 0; i < 5; i++)
    notifier.announce({
      kind: "record",
      mailbox: box(),
      recordKind: "to-child",
      seq: total + i + 1,
    });
  assert.deepEqual(readJournal(dir)[0]!.segments, [1, 2], "rotation resumed");
  assert.equal(notifier.stats().rotations, 1);
});

test("rotation failing: no segment build is attempted again until journal.retryMs, then exactly one", () => {
  build({ segmentMaxBytes: 65536, retainedSegments: 2 });
  fs.fail("link", errno("ENOSPC"), (args) => String(args[1]).endsWith("000000000002.seg"));
  const announce = (n: number, from: number) => {
    for (let i = 0; i < n; i++)
      notifier.announce({
        kind: "record",
        mailbox: box(),
        recordKind: "to-child",
        seq: from + i,
      });
  };
  const count = (name: string) => fs.calls.filter((c) => c === name).length;
  announce(900, 1); // fills the segment; the first failed rotation starts the window
  const before = {
    createFile: count("createFile"),
    link: count("link"),
    unlink: count("unlink"),
  };
  fs.reset();
  announce(300, 1000);
  assert.equal(count("createFile"), 0, "no temporary segment is built inside the window");
  assert.equal(count("link"), 0, "no link is attempted inside the window");
  assert.equal(count("unlink"), 0, "no unlink inside the window");
  assert.ok(before.createFile >= 1, "the first failure did try once");
  clock.advance(RETRY_MS);
  announce(50, 2000);
  assert.equal(count("createFile"), 1, "one attempt once the window has passed");
  assert.equal(count("link"), 1);
  assert.equal(notifier.stats().state, "open");
  assert.equal(warnings.length, 1, "still one issue for the episode");
});

test("migration lock held by another host: the write succeeds, one issue names the holder, one claim per window, recovery resumes", () => {
  let claims = 0;
  let held = true;
  lockOverride = {
    tryClaim(runId): MigrationClaim {
      claims++;
      if (held)
        return {
          kind: "held-other-host",
          hostId: "host-z",
          runId: randomUUID(),
        };
      return createMigrationLock({
        locksDir: join(dir, "locks"),
        hostId: HOST,
        ticketWaitMs: 1000,
      }).tryClaim(runId);
    },
    readOwnerRun: () =>
      createMigrationLock({
        locksDir: join(dir, "locks"),
        hostId: HOST,
        ticketWaitMs: 1000,
      }).readOwnerRun(),
  };
  build();
  write();
  assert.equal(store.readState(box())?.label, "worker");
  assert.equal(claims, 1, "one non-waiting attempt");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /host-z/);
  assert.match(warnings[0]!, /journal\.mode|scan mode/);
  assert.equal(existsSync(join(dir, "journal", "format.json")), false, "nothing was written");

  fs.reset();
  for (let i = 0; i < 4; i++) write();
  clock.advance(RETRY_MS - 1);
  write();
  assert.equal(claims, 1, "no second claim inside the window");
  assert.deepEqual(fs.calls, []);

  held = false;
  clock.advance(1);
  write();
  assert.equal(claims, 2);
  assert.equal(notifier.stats().state, "open");
  assert.equal(notices().length, 1, "notices resume");
  assert.equal(warnings.length, 1);
});

test("an unusable host identifier fails the same way and recovers when it resolves", () => {
  host = {
    ok: false,
    message: "journal host identifier unavailable (EACCES); set PELEGATE_HOST_ID",
  };
  build();
  write();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /PELEGATE_HOST_ID/);
  assert.equal(notifier.stats().state, "failing");
  assert.equal(existsSync(join(dir, "journal")), false);
  host = { ok: true, hostId: HOST, hostname: "alpha" };
  write();
  assert.equal(notices().length, 0, "still inside the window");
  clock.advance(RETRY_MS);
  write();
  assert.equal(notices().length, 1);
});

test("a second failure episode raises a second issue only after a notice succeeded in between", () => {
  build();
  write();
  fs.fail("write", errno("EIO"));
  write();
  clock.advance(RETRY_MS);
  write();
  assert.equal(warnings.length, 1, "the retry failed too, the episode is the same");
  fs.fail("write", null);
  clock.advance(RETRY_MS);
  write();
  assert.equal(notifier.stats().state, "open");
  fs.fail("write", errno("EIO"));
  write();
  assert.equal(warnings.length, 2, "a new episode after recovery");
});

test("a registry refresh that fails raises one issue and notices keep flowing", () => {
  build({ registryRefreshMs: 1000 });
  write();
  fs.fail("writeFileAtomic", errno("ENOSPC"));
  clock.advance(1000);
  clock.advance(1000);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /presence record/);
  write();
  assert.equal(notifier.stats().state, "open");
  assert.equal(notices().length, 2);
});

const REFRESH_MS = 1000;
const failingRecord = () => {
  const records = readRegistry(dir);
  assert.equal(records.length, 1, JSON.stringify(records));
  return records[0] as {
    series: string;
    refreshedAt: number;
    closedAt?: number;
    stats: { state: string; dropped: number };
  };
};

/**
 * An open series whose appends then fail (ENOSPC): the notifier is `failing` with one kept record.
 * A retry's series open fails too (its directory cannot be made), as on a full disk.
 */
function failOnAppend(): number {
  write();
  fs.fail("write", errno("ENOSPC"));
  fs.fail("mkdir", errno("ENOSPC"));
  write();
  assert.equal(notifier.stats().state, "failing");
  return clock.now();
}

test("a failed series' record is refreshed every journal.registryRefreshMs while failing, across failed retries (#303)", () => {
  build({ registryRefreshMs: REFRESH_MS });
  const failedAt = failOnAppend();
  fs.calls.length = 0;
  clock.advance(REFRESH_MS - 1);
  assert.deepEqual(fs.calls, [], "nothing before the first refresh");
  write();
  clock.advance(1);
  assert.deepEqual(fs.calls, ["writeFileAtomic"], "one registry write per refresh, nothing else");
  assert.equal(failingRecord().refreshedAt, failedAt + REFRESH_MS);
  assert.equal(failingRecord().stats.state, "failing");
  assert.equal(failingRecord().stats.dropped, 2, "the drop since the failure is on record");

  // The retry fails too (the disk is still full): the old record keeps refreshing.
  const { series } = failingRecord();
  const failures = notifier.stats().failures;
  clock.advance(RETRY_MS - REFRESH_MS);
  write();
  assert.equal(notifier.stats().state, "failing");
  assert.equal(notifier.stats().failures, failures + 1, "the retry's series open failed");
  assert.equal(readJournal(dir).length, 1, "and left no series behind");
  for (let tick = 1; tick <= 3; tick++) {
    fs.calls.length = 0;
    clock.advance(REFRESH_MS);
    assert.deepEqual(fs.calls, ["writeFileAtomic"], `tick ${tick} after the failed retry`);
  }
  const record = failingRecord();
  assert.equal(record.refreshedAt, clock.now());
  assert.equal(record.stats.state, "failing");
  assert.equal(record.stats.dropped, 3);
  assert.equal(record.series, series, "the first series' record");
  assert.equal(warnings.length, 1, "still the episode's one issue");
});

test("a failing refresh write is retried only at the next refresh, counted, and never logged again in the episode (#303)", () => {
  build({ registryRefreshMs: REFRESH_MS });
  const failedAt = failOnAppend();
  const failuresAtFailure = notifier.stats().failures;
  // The registry directory is unwritable from here on: no refresh can succeed.
  fs.fail("writeFileAtomic", errno("EACCES"));
  fs.calls.length = 0;
  const ticks = 5;
  clock.advance(REFRESH_MS * ticks);
  assert.deepEqual(
    fs.calls,
    Array<string>(ticks).fill("writeFileAtomic"),
    "one attempt per refresh, no hot retry",
  );
  assert.equal(
    notifier.stats().failures,
    failuresAtFailure + ticks,
    "each failed refresh is counted",
  );
  assert.equal(
    warnings.length,
    1,
    "and none is logged: the failure is already the episode's issue",
  );
  assert.equal(failingRecord().refreshedAt, failedAt, "the record stays as the failure wrote it");
  fs.fail("writeFileAtomic", null);
  clock.advance(REFRESH_MS);
  assert.equal(failingRecord().refreshedAt, clock.now(), "a later refresh that can write does");
});

test("recovery onto a new series removes the failed record for good: its refresh stops (#303)", () => {
  build({ registryRefreshMs: REFRESH_MS });
  failOnAppend();
  fs.fail("write", null);
  fs.fail("mkdir", null);
  clock.advance(RETRY_MS);
  write();
  assert.equal(notifier.stats().state, "open");
  const [fresh] = readRegistry(dir);
  assert.equal((fresh!.stats as { state: string }).state, "open");
  for (let tick = 0; tick < 3; tick++) {
    clock.advance(REFRESH_MS);
    const records = readRegistry(dir);
    assert.equal(records.length, 1, `tick ${tick}: the failed record is not written back`);
    assert.equal((records[0]!.stats as { state: string }).state, "open");
    assert.equal(records[0]!.series, fresh!.series);
  }
  assert.equal(clock.pending, 1, "only the new series' refresh timer");
});

function closeWhileFailing(evidence: boolean) {
  build({ registryRefreshMs: REFRESH_MS, registryStaleMs: REFRESH_MS * 3 });
  failOnAppend();
  // The last drop is the failing write; a close more than registryStaleMs later keeps nothing.
  clock.advance(REFRESH_MS * (evidence ? 1 : 4));
  notifier.close();
  assert.equal(clock.pending, 0, "no timer is left");
  const closed = readRegistry(dir);
  fs.calls.length = 0;
  clock.advance(REFRESH_MS * 5);
  assert.deepEqual(fs.calls, [], "no file-system call after close");
  assert.deepEqual(readRegistry(dir), closed, "the registry is as close left it");
  return closed;
}

test("after a close that keeps the failed record as evidence, it is no longer refreshed (#303)", () => {
  const closed = closeWhileFailing(true);
  assert.equal(closed.length, 1);
  assert.equal(closed[0]!.closedAt, closed[0]!.refreshedAt);
});

test("after a close that removes the failed record, it is not written back (#303)", () => {
  assert.deepEqual(closeWhileFailing(false), []);
});

test("a failure that outlasts journal.registryStaleMs and a failed retry: the writer's drops still count unattributed in the shadow (#303)", () => {
  const grace = 500;
  build({
    registryRefreshMs: REFRESH_MS,
    registryStaleMs: REFRESH_MS * 3,
    noticeGraceMs: grace,
    retryMs: RETRY_MS,
  });
  const settings = settingsWith({ journal: journal as never });
  const shadow = createJournalShadow({
    journalDir: join(dir, "journal"),
    hostId: "owner-host",
    settings: () => settings,
    clock,
  });
  try {
    write();
    shadow.poll(); // the series is known; its notices from here on are news
    const mailbox = basename(box());
    fs.fail("write", errno("ENOSPC"));
    fs.fail("mkdir", errno("ENOSPC"));
    const failedAt = clock.now();
    // Drops long after the failure: past registryStaleMs, at a retry that fails (the disk is still
    // full), and past registryStaleMs after that retry, in its second window.
    const drops = [0, REFRESH_MS * 4, RETRY_MS + REFRESH_MS, RETRY_MS + REFRESH_MS * 5];
    for (const offset of drops) {
      clock.advance(failedAt + offset - clock.now());
      write();
      assert.equal(notifier.stats().state, "failing");
      shadow.observe([mailbox]);
      clock.advance(grace);
      shadow.poll();
    }
    assert.ok(
      clock.now() - failedAt > settings.journal.registryStaleMs + RETRY_MS,
      "the failure outlasted the stale age and a retry window",
    );
    assert.equal(notifier.stats().written, 1);
    assert.equal(readJournal(dir).length, 1, "the retry opened no series: its open failed");
    assert.equal(notifier.stats().dropped, drops.length);
    const stats = shadow.stats();
    assert.equal(stats.unattributed, drops.length, JSON.stringify(stats));
    assert.equal(stats.unannounced, 0, JSON.stringify(stats));
  } finally {
    shadow.close();
  }
});

test("a store that wrote nothing durable (a veto) announces nothing, and a broken journal is never consulted", () => {
  build();
  fs.fail("mkdir", errno("EACCES"));
  assert.equal(
    store.remove(store.locate("scope-session", "absent"), () => false),
    false,
  );
  assert.deepEqual(fs.calls, []);
  assert.deepEqual(warnings, []);
});
