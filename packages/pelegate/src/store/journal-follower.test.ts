import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { segmentName } from "../journal/format.ts";
import { nodeJournalFs, type JournalFs } from "../journal/fs.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { observedFs, wrapFs } from "../../test/support/journal-fixtures.ts";
import {
  EPOCH,
  HOST,
  journalDir,
  mailboxName,
  notice,
  openSeries,
  writeMarker,
  writeRegistry,
} from "../../test/support/journal-shadow-fixtures.ts";
import { CapturingLogger } from "../../test/support/service-harness.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import type { JournalBatch } from "../ports/journal-follower.ts";
import { createJournalFollower } from "./journal-follower.ts";

function build(dir: string, over: { fs?: JournalFs; mode?: "scan" | "shadow" } = {}) {
  const clock = new FakeClock(1700000000000);
  const logger = new CapturingLogger();
  const settings = settingsWith({ journal: { mode: over.mode ?? "shadow" } });
  const follower = createJournalFollower({
    journalDir: dir,
    settings: () => settings,
    clock,
    logger,
    ...(over.fs ? { fs: over.fs } : {}),
  });
  const batches: JournalBatch[] = [];
  follower.subscribe((b) => batches.push(b));
  return { follower, clock, logger, batches, settings };
}

const last = (batches: JournalBatch[]): JournalBatch => {
  const b = batches.at(-1);
  assert.ok(b, "a batch was delivered");
  return b;
};

const kinds = (b: JournalBatch) => b.reconcile.map((r) => r.kind);

test("a poll coalesces notices by mailbox and keeps their count and gaps", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  const b = openSeries(dir, "b");
  const { follower, batches } = build(dir);
  t.after(() => follower.close());
  follower.poll(); // the baseline
  a.append(notice(mailboxName(1), { gapUs: 10 }));
  a.append(notice(mailboxName(2), { kind: "processed", recordKind: undefined }));
  b.append(notice(mailboxName(1), { gapUs: 20 }));
  a.append({ kind: "future-kind", mailbox: mailboxName(1) }); // unknown kind: still a change, no gap
  follower.poll();
  const batch = last(batches);
  assert.equal(batch.active, true);
  assert.equal(batch.complete, true);
  const byMailbox = new Map(batch.changed.map((c) => [c.mailbox, c]));
  assert.equal(batch.changed.length, 2, "each mailbox once");
  assert.equal(byMailbox.get(mailboxName(1))?.notices, 3);
  assert.deepEqual([...byMailbox.get(mailboxName(1))!.gapsUs].sort(), [10, 20]);
  assert.equal(byMailbox.get(mailboxName(2))?.notices, 1);
  // Each notice's kind, with its record kind, in read order, so a subscriber can tell what changed (#289).
  assert.deepEqual([...byMailbox.get(mailboxName(1))!.kinds].sort(), [
    "record:result",
    "record:result",
    "unknown",
  ]);
  assert.deepEqual(byMailbox.get(mailboxName(2))?.kinds, ["processed"]);
  assert.deepEqual(batch.reconcile, []);
  follower.poll();
  assert.deepEqual(last(batches).changed, [], "nothing new: an empty batch");
});

test("two subscribers see the same batch from one read", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  let opens = 0;
  const fs = observedFs((name) => {
    if (name === "openRead") opens += 1;
  });
  const { follower, batches } = build(dir, { fs });
  t.after(() => follower.close());
  const second: JournalBatch[] = [];
  follower.subscribe((b) => second.push(b));
  follower.poll();
  w.append(notice(mailboxName(1)));
  w.append(notice(mailboxName(2)));
  opens = 0;
  follower.poll();
  assert.equal(opens, 1, "the segment is opened once for both subscribers");
  assert.equal(batches.length, 2);
  assert.equal(second.length, 2);
  assert.equal(second.at(-1), batches.at(-1), "the same batch object");
  assert.deepEqual(
    last(second).changed.map((c) => c.mailbox),
    [mailboxName(1), mailboxName(2)],
  );
  assert.ok(Object.isFrozen(last(second).changed), "a subscriber cannot alter another's view");
});

test("a rotation between polls loses no notice and reports no gap", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { follower, batches } = build(dir);
  t.after(() => follower.close());
  follower.poll();
  const total = 150; // far past one 4096-byte test segment
  const seen = new Set<string>();
  for (let n = 1; n <= total; n++) {
    w.append(notice(mailboxName(n)));
    if (n % 7 === 0) {
      follower.poll();
      for (const c of last(batches).changed) seen.add(c.mailbox);
    }
  }
  follower.poll();
  for (const c of last(batches).changed) seen.add(c.mailbox);
  assert.ok(w.segment > 1, "the writer rotated");
  assert.equal(seen.size, total);
  assert.equal(batches.flatMap((b) => b.reconcile).length, 0);
});

test("a gap is reported to every subscriber", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { follower, batches } = build(dir);
  t.after(() => follower.close());
  const second: JournalBatch[] = [];
  follower.subscribe((b) => second.push(b));
  follower.poll();
  for (let n = 1; n <= 3; n++) w.append(notice(mailboxName(n)));
  const file = join(dir, EPOCH, HOST, "s1", segmentName(1));
  const bytes = readFileSync(file);
  const at = Math.floor(bytes.length / 2);
  writeFileSync(
    file,
    Buffer.concat([bytes.subarray(0, at), Buffer.from("garbage!!"), bytes.subarray(at)]),
  );
  follower.poll();
  for (const got of [last(batches), last(second)]) {
    const gap = got.reconcile.find((r) => r.kind === "gap");
    assert.ok(gap && gap.kind === "gap", JSON.stringify(got.reconcile));
    assert.equal(gap.series, `${HOST}/s1`);
    assert.equal(gap.reason, "corrupt");
  }
});

test("a subscriber that throws affects neither the others nor the follower", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const clock = new FakeClock(1700000000000);
  const logger = new CapturingLogger();
  const settings = settingsWith({ journal: { mode: "shadow" } });
  const follower = createJournalFollower({
    journalDir: dir,
    settings: () => settings,
    clock,
    logger,
  });
  t.after(() => follower.close());
  const before: JournalBatch[] = [];
  const after: JournalBatch[] = [];
  follower.subscribe((b) => before.push(b));
  follower.subscribe(() => {
    throw new Error("subscriber broke");
  });
  follower.subscribe((b) => after.push(b));
  follower.poll();
  w.append(notice(mailboxName(1)));
  assert.doesNotThrow(() => follower.poll());
  w.append(notice(mailboxName(2)));
  assert.doesNotThrow(() => follower.poll());
  for (const got of [before, after]) {
    assert.equal(got.length, 3, "every poll delivered to every other subscriber");
    assert.deepEqual(
      got.slice(1).map((b) => b.changed.map((c) => c.mailbox)),
      [[mailboxName(1)], [mailboxName(2)]],
    );
  }
  const warns = logger.at("warn").filter((l) => l.message.includes("subscriber failed"));
  assert.equal(warns.length, 1, "the same failure is logged once");
});

test("a poll from inside a delivery does nothing, and an unsubscribed subscriber hears nothing more", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1");
  const { follower, batches } = build(dir);
  t.after(() => follower.close());
  let inner = 0;
  const unsubscribe = follower.subscribe(() => {
    inner += 1;
    follower.poll();
  });
  follower.poll();
  assert.equal(inner, 1);
  assert.equal(batches.length, 1, "the nested poll delivered nothing");
  unsubscribe();
  follower.poll();
  assert.equal(inner, 1);
  assert.equal(batches.length, 2);
});

test("an epoch change, a vanished series and an unreadable notice are reasons to reconcile", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  openSeries(dir, "s2");
  const { follower, batches } = build(dir);
  t.after(() => follower.close());
  follower.poll();
  w.append({ kind: "record", mailbox: "not-a-mailbox", at: 1 });
  follower.poll();
  assert.deepEqual(last(batches).reconcile, [{ kind: "unreadable-notice", series: `${HOST}/s1` }]);
  assert.deepEqual(last(batches).changed, []);
  rmSync(join(dir, EPOCH, HOST, "s2"), { recursive: true });
  follower.poll();
  assert.deepEqual(last(batches).reconcile, [{ kind: "vanished", series: `${HOST}/s2` }]);
  const next = "fedcba9876543210fedcba9876543210";
  writeMarker(dir, next);
  openSeries(dir, "s3", next).append(notice(mailboxName(4)));
  follower.poll();
  const batch = last(batches);
  assert.deepEqual(kinds(batch), ["epoch"]);
  assert.deepEqual(
    batch.changed.map((c) => c.mailbox),
    [mailboxName(4)],
    "the new epoch is read from byte 0",
  );
  assert.equal(batch.series.created, 1);
});

test("a live writer whose registry reports new drops is a reason to reconcile, once per increase", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "quiet");
  const { follower, batches, clock, settings } = build(dir);
  t.after(() => follower.close());
  const { registryStaleMs, registryRefreshMs } = settings.journal;
  follower.poll();
  clock.advance(registryStaleMs); // the series is quiet: the registry is read for its liveness
  writeRegistry(dir, "quiet", { refreshedAt: clock.now(), dropped: 2 });
  follower.poll();
  assert.deepEqual(last(batches).reconcile, [{ kind: "drops", series: `${HOST}/quiet` }]);
  clock.advance(registryRefreshMs);
  writeRegistry(dir, "quiet", { refreshedAt: clock.now(), dropped: 2 });
  follower.poll();
  assert.deepEqual(last(batches).reconcile, [], "the same count is not news");
  clock.advance(registryRefreshMs);
  writeRegistry(dir, "quiet", { refreshedAt: clock.now(), dropped: 3 });
  follower.poll();
  assert.deepEqual(kinds(last(batches)), ["drops"]);
});

test("scan mode and an absent journal are inert batches that read nothing", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1").append(notice(mailboxName(1)));
  const calls: string[] = [];
  const fs = observedFs((name) => calls.push(name));
  const scan = build(dir, { fs, mode: "scan" });
  t.after(() => scan.follower.close());
  scan.follower.poll();
  assert.deepEqual(calls, []);
  assert.equal(last(scan.batches).active, false);
  const absent = build(join(dir, "nothing-here"));
  t.after(() => absent.follower.close());
  absent.follower.poll();
  assert.equal(last(absent.batches).active, false);
  assert.deepEqual(last(absent.batches).changed, []);
});

test("a journal that appears after the follower started is read from byte 0", (t) => {
  const dir = journalDir(t);
  const { follower, batches } = build(dir);
  t.after(() => follower.close());
  follower.poll();
  writeMarker(dir);
  openSeries(dir, "s1").append(notice(mailboxName(1)));
  follower.poll();
  assert.deepEqual(
    last(batches).changed.map((c) => c.mailbox),
    [mailboxName(1)],
  );
});

test("a poll that fails part-way delivers what it read, marked incomplete, and the next poll recovers", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1");
  openSeries(dir, "s2");
  let broken = true;
  // At the baseline each series' reader looks up its recorded end by listing the series directory;
  // an EIO there is not a file-system gap the reader absorbs, so the pass fails part-way.
  const fs = wrapFs({
    list: (p) => {
      if (broken && p.endsWith(join(HOST, "s2")))
        throw Object.assign(new Error("EIO: input/output error"), { code: "EIO" });
      return nodeJournalFs.list(p);
    },
  });
  const { follower, batches, logger } = build(dir, { fs });
  t.after(() => follower.close());
  assert.doesNotThrow(() => follower.poll());
  const partial = last(batches);
  assert.equal(partial.active, true);
  assert.equal(partial.complete, false);
  assert.equal(logger.at("warn").length, 1);
  broken = false;
  follower.poll();
  assert.equal(last(batches).complete, true);
  assert.equal(
    batches.reduce((n, b) => n + b.series.found, 0),
    2,
    "each series is found once across the two polls",
  );
});
