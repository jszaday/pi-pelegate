import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { encodeFrame, encodeJsonBody, segmentName } from "../journal/format.ts";
import { nodeJournalFs, type JournalFs } from "../journal/fs.ts";
import { scopeDigest } from "../journal/notice.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { LIMITS, observedFs, wrapFs } from "../../test/support/journal-fixtures.ts";
import { SeriesWriter } from "../journal/writer.ts";
import {
  EPOCH,
  HOST,
  journalDir,
  mailboxName,
  notice,
  openSeries,
  writeMarker,
  writeRegistry,
} from "../../test/support/journal-series-fixtures.ts";
import { CapturingLogger } from "../../test/support/service-harness.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import type { JournalBatch, JournalFollower } from "../ports/journal-follower.ts";
import { createJournalFollower } from "./journal-follower.ts";

function build(dir: string, over: { fs?: JournalFs } = {}) {
  const clock = new FakeClock(1700000000000);
  const logger = new CapturingLogger();
  const settings = settingsWith();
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

test("a poll coalesces notices by mailbox and keeps their count and kinds", (t) => {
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

// The follower no longer collects gaps (#338), but a notice's `gapUs` is still validated on read:
// a well-formed gap leaves the notice trusted, a malformed one makes it `unknown`. Mutation tried:
// `parseNotice` stops checking `gapUs`; the malformed one then reads as a trusted record.
test("a notice's gap is still validated on read, though the follower no longer collects it", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  const { follower, batches } = build(dir);
  t.after(() => follower.close());
  follower.poll(); // the baseline
  a.append(notice(mailboxName(1), { gapUs: 10 }));
  a.append(notice(mailboxName(2), { gapUs: -1 }));
  follower.poll();
  const byMailbox = new Map(last(batches).changed.map((c) => [c.mailbox, c]));
  assert.deepEqual(byMailbox.get(mailboxName(1))?.kinds, ["record:result"]);
  assert.deepEqual(byMailbox.get(mailboxName(2))?.kinds, ["unknown"]);
  assert.equal(
    byMailbox.get(mailboxName(2))?.unscoped,
    true,
    "an untrusted notice may be any scope's",
  );
  assert.equal("gapsUs" in byMailbox.get(mailboxName(1))!, false, "no gap collection");
});

// Mutations tried (#343): the follower never records a digest (`scopes` always empty); it never
// sets `unscoped`; it takes an untrusted notice's digest. Each fails below.
test("a poll passes on the scope digests of each mailbox's notices, and whether any had none", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  const { follower, batches } = build(dir);
  t.after(() => follower.close());
  follower.poll(); // the baseline
  const own = follower.scopeDigest("scope-own");
  const other = follower.scopeDigest("scope-other");
  assert.equal(own, scopeDigest("scope-own"), "the digest the writer stamps");
  a.append(notice(mailboxName(1), { scope: own }));
  a.append(notice(mailboxName(1), { scope: other }));
  a.append(notice(mailboxName(1), { scope: own }));
  a.append(notice(mailboxName(2), { scope: own }));
  a.append(notice(mailboxName(2)));
  // Not a well-formed notice (no `at`), so its digest is not trusted.
  a.append({ kind: "record", mailbox: mailboxName(3), scope: own });
  follower.poll();
  const byMailbox = new Map(last(batches).changed.map((c) => [c.mailbox, c]));
  const scopes = (n: number) => {
    const c = byMailbox.get(mailboxName(n));
    return { scopes: c?.scopes, unscoped: c?.unscoped };
  };
  assert.deepEqual(scopes(1), { scopes: [own, other], unscoped: false }, "each digest once");
  assert.deepEqual(scopes(2), { scopes: [own], unscoped: true });
  assert.deepEqual(scopes(3), { scopes: [], unscoped: true });
  assert.ok(Object.isFrozen(byMailbox.get(mailboxName(1))?.scopes));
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
  const settings = settingsWith();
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

// A writer that newly reports `failing` is a reason even when its drop count did not rise: a record
// may turn failing before it counts the notice it lost (this build counts it first, so only this
// crafted record shows it; the end-to-end failing child in test/journal-owner-drops.test.ts cannot).
// Mutation tried: the `failing && !before.failing` term removed. Fails: no reason at the second read.
test("a live writer that newly reports failing is a reason to reconcile, once per episode", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "quiet");
  const { follower, batches, clock, settings } = build(dir);
  t.after(() => follower.close());
  const { registryStaleMs, registryRefreshMs } = settings.journal;
  follower.poll();
  clock.advance(registryStaleMs);
  writeRegistry(dir, "quiet", { refreshedAt: clock.now(), dropped: 0, state: "open" });
  follower.poll();
  assert.deepEqual(last(batches).reconcile, [], "a healthy record is no news");
  clock.advance(registryRefreshMs);
  writeRegistry(dir, "quiet", { refreshedAt: clock.now(), dropped: 0, state: "failing" });
  follower.poll();
  assert.deepEqual(last(batches).reconcile, [{ kind: "drops", series: `${HOST}/quiet` }]);
  clock.advance(registryRefreshMs);
  writeRegistry(dir, "quiet", { refreshedAt: clock.now(), dropped: 0, state: "failing" });
  follower.poll();
  assert.deepEqual(last(batches).reconcile, [], "still failing is not news");
});

// #281: the owner acts on a drops reason (a reconcile scan follows), so the registry is
// read every journal.registryRefreshMs, not only while a series is quiet. Mutation tried: the
// per-poll registry read removed. Fails: no drops reason while the series is busy.
test("a live writer's new drops are a reason even while its series is busy", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const busy = openSeries(dir, "busy");
  const { follower, batches, clock, settings } = build(dir);
  t.after(() => follower.close());
  follower.poll();
  clock.advance(settings.journal.registryRefreshMs);
  busy.append(notice(mailboxName(1)));
  writeRegistry(dir, "busy", { refreshedAt: clock.now(), dropped: 1 });
  follower.poll();
  assert.deepEqual(kinds(last(batches)), ["drops"]);
});

test("an absent journal is an inert batch that reads nothing", (t) => {
  const dir = journalDir(t);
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
  // A failure outside any one series (here reading the settings that open a series) ends the pass;
  // a series that cannot be read no longer does (#309, below).
  const base = settingsWith();
  let broken = true;
  const journal = { ...base.journal };
  Object.defineProperty(journal, "tailReopenAttempts", {
    get: () => {
      if (broken) throw new Error("settings unavailable");
      return base.journal.tailReopenAttempts;
    },
  });
  const settings = { ...base, journal };
  const follower = createJournalFollower({
    journalDir: dir,
    settings: () => settings,
    clock: new FakeClock(1700000000000),
    logger: new CapturingLogger(),
  });
  t.after(() => follower.close());
  const batches: JournalBatch[] = [];
  follower.subscribe((b) => batches.push(b));
  assert.doesNotThrow(() => follower.poll());
  const partial = last(batches);
  assert.equal(partial.active, true);
  assert.equal(partial.complete, false);
  broken = false;
  follower.poll();
  assert.equal(last(batches).complete, true);
  assert.equal(
    batches.reduce((n, b) => n + b.series.found, 0),
    2,
    "each series is found once across the two polls",
  );
});

const EACCES = () => Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });

/**
 * A file system on which no segment of a series named in `denied` can be opened, as when another
 * user's writer created it under umask 077; `calls` counts each such series' calls by name.
 */
function deniedFs(dir: string, denied: Set<string>, calls: Map<string, number>): JournalFs {
  const seriesOf = (p: string): string | undefined => {
    for (const s of denied) {
      const root = join(dir, EPOCH, HOST, s);
      if (p === root || dirname(p) === root) return s;
    }
    return undefined;
  };
  const count = (p: string, name: string) => {
    const s = seriesOf(p);
    if (s !== undefined) calls.set(`${s}:${name}`, (calls.get(`${s}:${name}`) ?? 0) + 1);
    return s;
  };
  return wrapFs({
    openRead: (p) => {
      if (count(p, "openRead") !== undefined) throw EACCES();
      return nodeJournalFs.openRead(p);
    },
    list: (p) => {
      count(p, "list");
      return nodeJournalFs.list(p);
    },
  });
}

const gapsOf = (b: JournalBatch, series: string) =>
  b.reconcile.filter((r) => r.kind === "gap" && r.series === `${HOST}/${series}`);

test("one series whose end cannot be read at the baseline stops no other series (#309)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const writers = ["a", "b", "c"].map((s) => openSeries(dir, s));
  // History the baseline skips for a and c; b's must not be skipped, since its end was never read.
  writers[1]!.append(notice(mailboxName(20)));
  const denied = new Set(["b"]);
  const calls = new Map<string, number>();
  const { follower, batches, logger } = build(dir, {
    fs: deniedFs(dir, denied, calls),
  });
  t.after(() => follower.close());
  follower.poll();
  const baseline = last(batches);
  assert.equal(baseline.active, true);
  assert.equal(baseline.complete, true, "the other series were read: the poll is complete");
  assert.equal(baseline.series.found, 3);
  assert.equal(baseline.series.created, 1, "b is read from byte 0, not resumed at an end");
  assert.deepEqual(
    gapsOf(baseline, "b").map((g) => g.kind === "gap" && g.reason),
    ["io"],
    JSON.stringify(baseline.reconcile),
  );
  writers.forEach((w, n) => w.append(notice(mailboxName(n + 1))));
  follower.poll();
  const next = last(batches);
  assert.equal(next.complete, true);
  assert.deepEqual(
    next.changed.map((c) => c.mailbox).sort(),
    [mailboxName(1), mailboxName(3)],
    "a and c are read on the same poll",
  );
  assert.deepEqual(next.reconcile, [], "the same failure is reported once");

  // The error clears: b is read from byte 0, its history included, and nothing is lost.
  denied.clear();
  follower.poll();
  const recovered = last(batches);
  assert.deepEqual(
    recovered.changed.map((c) => c.mailbox),
    [mailboxName(20), mailboxName(2)],
  );
  assert.deepEqual(recovered.reconcile, []);
  assert.equal(
    batches.reduce((n, b) => n + b.series.found - b.series.created, 0),
    2,
    "only a and c were resumed at their recorded end",
  );
  // A later failure is a new one: reported again (and logged once, the same cause as before).
  denied.add("b");
  writers[1]!.append(notice(mailboxName(21)));
  follower.poll();
  assert.equal(gapsOf(last(batches), "b").length, 1, JSON.stringify(last(batches).reconcile));
  assert.equal(
    logger.at("warn").length,
    1,
    logger
      .at("warn")
      .map((l) => l.message)
      .join("\n"),
  );
});

test("a series that stays unreadable is reported and logged once and costs one attempt per poll (#309)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  const b = openSeries(dir, "b");
  const denied = new Set(["b"]);
  const calls = new Map<string, number>();
  const { follower, batches, logger } = build(dir, {
    fs: deniedFs(dir, denied, calls),
  });
  t.after(() => follower.close());
  const polls = 20;
  for (let n = 1; n <= polls; n++) {
    a.append(notice(mailboxName(n)));
    b.append(notice(mailboxName(100 + n)));
    calls.clear();
    follower.poll();
    // One read attempt per poll (the follower's lowest-segment lookup and the reader's listing,
    // then the open that fails), plus the recorded-end lookup at the baseline: a retry bounded by
    // the poll cadence, not a loop.
    assert.equal(calls.get("b:openRead"), n === 1 ? 2 : 1, JSON.stringify([...calls]));
    assert.ok((calls.get("b:list") ?? 0) <= (n === 1 ? 3 : 2), JSON.stringify([...calls]));
  }
  assert.equal(
    batches.reduce((n, batch) => n + gapsOf(batch, "b").length, 0),
    1,
    "one reason for the whole failure",
  );
  assert.equal(
    batches.reduce((n, batch) => n + batch.changed.length, 0),
    polls - 1,
    "a is read on every poll after its baseline",
  );
  assert.equal(logger.at("warn").length, 1, "logged once");
});

test("a series whose recorded end cannot be read after the baseline is retried and reported when it resumes (#309)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  const b = openSeries(dir, "b");
  let vanishOnce = false;
  let denied = false;
  const aDir = join(dir, EPOCH, HOST, "a");
  const fs = wrapFs({
    // The cursor's segment seems gone once (a discarded cursor), then the series cannot be listed,
    // so the reader cannot look up the recorded end it must resume at.
    openRead: (p) => {
      if (vanishOnce && dirname(p) === aDir) {
        vanishOnce = false;
        throw Object.assign(new Error("ENOENT: no such file"), {
          code: "ENOENT",
        });
      }
      return nodeJournalFs.openRead(p);
    },
    list: (p) => {
      if (denied && p === aDir) throw EACCES();
      return nodeJournalFs.list(p);
    },
  });
  const { follower, batches, logger } = build(dir, { fs });
  t.after(() => follower.close());
  follower.poll(); // the baseline
  vanishOnce = true;
  denied = true;
  a.append(notice(mailboxName(1)));
  b.append(notice(mailboxName(2)));
  follower.poll();
  const failed = last(batches);
  assert.equal(failed.complete, true);
  assert.deepEqual(
    gapsOf(failed, "a").map((g) => g.kind === "gap" && g.reason),
    ["missing-segment", "io"],
  );
  assert.deepEqual(
    failed.changed.map((c) => c.mailbox),
    [mailboxName(2)],
    "b, after a in map order, is still read",
  );
  a.append(notice(mailboxName(3)));
  b.append(notice(mailboxName(4)));
  follower.poll();
  assert.deepEqual(last(batches).reconcile, [], "still failing: not news");
  assert.deepEqual(
    last(batches).changed.map((c) => c.mailbox),
    [mailboxName(4)],
  );
  denied = false;
  a.append(notice(mailboxName(5)));
  follower.poll();
  // a resumes at its recorded end now, past notices 3 and 5: that is a reason to reconcile.
  assert.deepEqual(
    gapsOf(last(batches), "a").map((g) => g.kind === "gap" && g.reason),
    ["io"],
  );
  a.append(notice(mailboxName(6)));
  follower.poll();
  assert.deepEqual(
    last(batches).changed.map((c) => c.mailbox),
    [mailboxName(6)],
  );
  assert.deepEqual(last(batches).reconcile, []);
  assert.equal(logger.at("warn").length, 1);
});

test("an error that is not a file-system error in one series stops no other series (#309)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  const b = openSeries(dir, "b");
  const aDir = join(dir, EPOCH, HOST, "a");
  let broken = true;
  const fs = wrapFs({
    openRead: (p) => {
      if (broken && dirname(p) === aDir) throw new Error("a bug in the reader");
      return nodeJournalFs.openRead(p);
    },
  });
  const { follower, batches, logger } = build(dir, { fs });
  t.after(() => follower.close());
  follower.poll();
  assert.equal(last(batches).complete, true);
  assert.deepEqual(
    gapsOf(last(batches), "a").map((g) => g.kind === "gap" && g.reason),
    ["io"],
    "the failed lookup of its end and the failed read are one failure, reported once",
  );
  a.append(notice(mailboxName(1)));
  b.append(notice(mailboxName(2)));
  follower.poll();
  assert.deepEqual(
    last(batches).changed.map((c) => c.mailbox),
    [mailboxName(2)],
    "b, after a in map order, is read",
  );
  assert.deepEqual(last(batches).reconcile, [], "the same failure is reported once");
  broken = false;
  follower.poll();
  assert.deepEqual(
    last(batches).changed.map((c) => c.mailbox),
    [mailboxName(1)],
    "a, read from byte 0, loses nothing",
  );
  assert.equal(logger.at("warn").length, 1);
});

test("an error that is not a file-system error after the baseline is reported and logged once (#309)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const a = openSeries(dir, "a");
  const aDir = join(dir, EPOCH, HOST, "a");
  let broken = false;
  const fs = wrapFs({
    openRead: (p) => {
      if (broken && dirname(p) === aDir) throw new Error("a bug in the reader");
      return nodeJournalFs.openRead(p);
    },
  });
  const { follower, batches, logger } = build(dir, { fs });
  t.after(() => follower.close());
  follower.poll();
  broken = true;
  a.append(notice(mailboxName(1)));
  follower.poll();
  assert.equal(last(batches).complete, true);
  assert.deepEqual(
    gapsOf(last(batches), "a").map((g) => g.kind === "gap" && g.reason),
    ["io"],
  );
  assert.equal(last(batches).reconcile.length, 1);
  assert.equal(logger.at("warn").length, 1);
  assert.match(logger.at("warn")[0]!.message, /not a file-system error/);
});

test("an io failure recurs as news after a pass without one, even at the same place (#309)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "a");
  const aDir = join(dir, EPOCH, HOST, "a");
  let denied = false;
  const fs = wrapFs({
    openRead: (p) => {
      if (denied && dirname(p) === aDir) throw EACCES();
      return nodeJournalFs.openRead(p);
    },
  });
  const { follower, batches } = build(dir, { fs });
  t.after(() => follower.close());
  follower.poll();
  // Two bytes of a frame that never completes: a pass reads past nothing, so the cursor stays put.
  appendFileSync(join(aDir, segmentName(1)), Buffer.from([0x50, 0x4c]));
  const reasons: number[] = [];
  for (const deny of [true, false, true]) {
    denied = deny;
    follower.poll();
    reasons.push(last(batches).reconcile.length);
  }
  assert.deepEqual(reasons, [1, 0, 1]);
});

test("an io failure that recurs further on in the same episode is not news again (#309)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "a");
  const aDir = join(dir, EPOCH, HOST, "a");
  const deniedSegments = new Set<string>();
  const fs = wrapFs({
    openRead: (p) => {
      if (dirname(p) === aDir && deniedSegments.has(p)) throw EACCES();
      return nodeJournalFs.openRead(p);
    },
  });
  const { follower, batches, logger } = build(dir, { fs });
  t.after(() => follower.close());
  follower.poll();
  deniedSegments.add(join(aDir, segmentName(1)));
  deniedSegments.add(join(aDir, segmentName(2)));
  let n = 0;
  while (w.segment < 2) w.append(notice(mailboxName(++n)));
  w.append(notice(mailboxName(++n)));
  follower.poll();
  assert.equal(gapsOf(last(batches), "a").length, 1, "the failure starts at the cursor");
  // Segment 1 can be read again, 2 cannot: the pass reads on, then fails further on.
  deniedSegments.delete(join(aDir, segmentName(1)));
  follower.poll();
  assert.ok(last(batches).changed.length > 0, "what could be read is delivered");
  assert.deepEqual(last(batches).reconcile, [], "the same episode: not news");
  assert.equal(logger.at("warn").length, 1);
  deniedSegments.clear();
  follower.poll();
  assert.equal(
    batches.reduce((count, b) => count + b.changed.length, 0),
    n,
    "every notice is delivered once the error clears",
  );
});

/** A series created after the baseline with a segment of another epoch, so it is set aside. */
function setAside(dir: string) {
  const aDir = join(dir, EPOCH, HOST, "a");
  SeriesWriter.open({
    dir: aDir,
    epoch: "fedcba9876543210fedcba9876543210",
    host: HOST,
    series: "a",
    limits: LIMITS,
  });
  return aDir;
}

/** Replaces the set-aside series with a valid one that is appended until it rotates. */
function replaceWithValid(dir: string, aDir: string): SeriesWriter {
  rmSync(aDir, { recursive: true });
  const w = openSeries(dir, "a");
  let n = 0;
  while (w.segment < 2) w.append(notice(mailboxName(++n)));
  return w;
}

test("a set-aside series that resumes at its recorded end reports what it skips (#309)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "b");
  const { follower, batches } = build(dir);
  t.after(() => follower.close());
  follower.poll();
  const aDir = setAside(dir);
  follower.poll();
  assert.deepEqual(
    gapsOf(last(batches), "a").map((g) => g.kind === "gap" && g.reason),
    ["epoch"],
  );
  follower.poll();
  assert.deepEqual(last(batches).reconcile, [], "set aside: not read, not reported again");
  const w = replaceWithValid(dir, aDir);
  follower.poll();
  // It resumes at the end of its newest segment, past the notices appended since it was set
  // aside, so a scan must follow.
  assert.deepEqual(
    gapsOf(last(batches), "a").map((g) => g.kind === "gap" && g.reason),
    ["epoch"],
  );
  w.append(notice(mailboxName(99)));
  follower.poll();
  assert.deepEqual(
    last(batches).changed.map((c) => c.mailbox),
    [mailboxName(99)],
    "then it is followed",
  );
  assert.deepEqual(last(batches).reconcile, []);
});

test("a set-aside series whose recorded end cannot be read stays set aside and is retried (#309)", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const { follower, batches, logger } = build(dir, {
    fs: wrapFs({
      openRead: (p) => {
        if (denied && dirname(p) === join(dir, EPOCH, HOST, "a")) throw EACCES();
        return nodeJournalFs.openRead(p);
      },
    }),
  });
  let denied = false;
  t.after(() => follower.close());
  follower.poll();
  const aDir = setAside(dir);
  follower.poll();
  denied = true;
  replaceWithValid(dir, aDir);
  follower.poll();
  assert.deepEqual(
    gapsOf(last(batches), "a").map((g) => g.kind === "gap" && g.reason),
    ["io"],
    "the failed lookup is reported",
  );
  follower.poll();
  assert.deepEqual(last(batches).reconcile, [], "the same failure: not news");
  denied = false;
  follower.poll();
  assert.deepEqual(
    gapsOf(last(batches), "a").map((g) => g.kind === "gap" && g.reason),
    ["epoch"],
    "it resumes as the set-aside series it still is",
  );
  assert.equal(logger.at("warn").length, 1);
});

// -- moved from the shadow comparison's tests (#320): what the follower itself decides ------------

/** The first segment's path of a series, for hand-damaging it. */
const segmentPath = (dir: string, series: string, n = 1) =>
  join(dir, EPOCH, HOST, series, segmentName(n));

const mailboxes = (b: JournalBatch) => b.changed.map((c) => c.mailbox);

test("a series that existed at the first poll is history; one created later is read from byte 0", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const old = openSeries(dir, "old");
  for (let n = 1; n <= 3; n++) old.append(notice(mailboxName(n)));
  const { follower, batches } = build(dir);
  t.after(() => follower.close());
  follower.poll();
  assert.deepEqual(mailboxes(last(batches)), [], "history is skipped, not replayed");
  assert.deepEqual(last(batches).series, { found: 1, created: 0, tornCompleted: 0 });
  old.append(notice(mailboxName(4)));
  openSeries(dir, "new").append(notice(mailboxName(5)));
  follower.poll();
  assert.deepEqual(mailboxes(last(batches)).sort(), [mailboxName(4), mailboxName(5)]);
  assert.equal(last(batches).series.created, 1, "the new series' first notice is news");
});

test("a torn tail that later completes is counted as completed, not as a gap", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { follower, batches } = build(dir);
  t.after(() => follower.close());
  follower.poll();
  w.append(notice(mailboxName(1)));
  const frame = encodeFrame(encodeJsonBody(notice(mailboxName(2))), LIMITS.frameMaxBytes);
  const file = segmentPath(dir, "s1");
  appendFileSync(file, frame.subarray(0, frame.length - 5));
  follower.poll();
  follower.poll(); // still torn, still waiting (tailReopenAttempts not spent)
  appendFileSync(file, frame.subarray(frame.length - 5));
  follower.poll();
  assert.deepEqual(
    batches.flatMap((b) => b.reconcile),
    [],
    "no gap",
  );
  assert.equal(
    batches.reduce((n, b) => n + b.series.tornCompleted, 0),
    1,
  );
  assert.deepEqual(batches.flatMap(mailboxes), [mailboxName(1), mailboxName(2)]);
});

test("a torn tail that never completes becomes a gap, not a completion", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "s1");
  const { follower, batches, settings } = build(dir);
  t.after(() => follower.close());
  follower.poll();
  w.append(notice(mailboxName(1)));
  const frame = encodeFrame(encodeJsonBody(notice(mailboxName(2))), LIMITS.frameMaxBytes);
  appendFileSync(segmentPath(dir, "s1"), frame.subarray(0, frame.length - 5));
  for (let i = 0; i <= settings.journal.tailReopenAttempts; i++) follower.poll();
  assert.deepEqual(batches.flatMap(kinds), ["gap"]);
  assert.equal(
    batches.reduce((n, b) => n + b.series.tornCompleted, 0),
    0,
  );
});

test("a damaged series header is reported once, not once per pass", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const { follower, batches } = build(dir);
  t.after(() => follower.close());
  follower.poll();
  mkdirSync(join(dir, EPOCH, HOST, "bad"), { recursive: true });
  writeFileSync(segmentPath(dir, "bad"), Buffer.alloc(64, 0xff));
  for (let i = 0; i < 8; i++) follower.poll();
  assert.ok(batches.flatMap(kinds).length <= 1, JSON.stringify(batches.flatMap(kinds)));
});

test("a corrupt or unreadable journal never throws and is logged once", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  openSeries(dir, "s1").append(notice(mailboxName(1)));
  writeFileSync(segmentPath(dir, "s1"), Buffer.from("not a journal segment at all, just bytes"));
  mkdirSync(join(dir, EPOCH, HOST, "s2"), { recursive: true });
  writeFileSync(segmentPath(dir, "s2"), Buffer.alloc(64, 0xff));
  const eio = () => Object.assign(new Error("EIO: input/output error"), { code: "EIO" });
  const fs = wrapFs({
    statSize: (p) => {
      if (p.includes("s2")) throw eio();
      return nodeJournalFs.statSize(p);
    },
    list: (p) => {
      if (p.endsWith(HOST)) throw eio();
      return nodeJournalFs.list(p);
    },
  });
  const { follower, logger } = build(dir, { fs });
  assert.doesNotThrow(() => {
    for (let i = 0; i < 5; i++) follower.poll();
    follower.close();
  });
  assert.equal(logger.at("warn").length, 1, "the same failure is logged once, not once per pass");
  // The real file system with the same damaged files: nothing throws.
  const real = build(dir);
  assert.doesNotThrow(() => {
    real.follower.poll();
    real.follower.poll();
    real.follower.close();
  });
});

test("a marker that cannot be read (EIO) never throws and is logged once, even by a throwing logger", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const fs = wrapFs({
    readFile: () => {
      throw Object.assign(new Error("EIO: input/output error"), { code: "EIO" });
    },
  });
  const { follower, logger } = build(dir, { fs });
  assert.doesNotThrow(() => {
    for (let i = 0; i < 4; i++) follower.poll();
    follower.close();
  });
  assert.equal(logger.at("warn").length, 1);
  const throwing = build(dir, { fs });
  for (const level of ["debug", "info", "warn", "error"] as const)
    throwing.logger[level] = () => {
      throw new Error("logger broke");
    };
  assert.doesNotThrow(() => {
    throwing.follower.poll();
    throwing.follower.close();
  });
});

/** Every file-system call a follower made during `during`, by name. */
function callsDuring(
  dir: string,
  during: (
    follower: JournalFollower,
    clock: FakeClock,
    count: { reset(): void; names(): string[] },
  ) => void,
): void {
  let names: string[] = [];
  const fs = observedFs((name) => names.push(name));
  const { follower, clock } = build(dir, { fs });
  try {
    during(follower, clock, { reset: () => (names = []), names: () => names });
  } finally {
    follower.close();
  }
}

function seriesWithNotice(dir: string, count: number): void {
  for (let n = 0; n < count; n++) openSeries(dir, `s${n}`).append(notice(mailboxName(n + 1)));
}

test("an idle pass over series with nothing new makes no open, read or listing of a series", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  seriesWithNotice(dir, 10);
  let seen: string[] = [];
  callsDuring(dir, (follower, _clock, calls) => {
    follower.poll(); // the baseline
    calls.reset();
    follower.poll();
    seen = [...calls.names()];
  });
  for (const name of ["openRead", "read", "openAppend", "createFile"])
    assert.equal(
      seen.filter((n) => n === name).length,
      0,
      `${name} calls in an idle pass: ${seen.join(",")}`,
    );
});

test("an idle pass costs exactly 3 file-system calls at 5 and at 50 retired series", (t) => {
  // The marker read, the epoch listing and the host listing; a retired series costs nothing, and
  // the registry is read at most once per journal.registryRefreshMs.
  const { registryStaleMs, registryRefreshMs } = settingsWith().journal;
  for (const count of [5, 50]) {
    const dir = journalDir(t);
    writeMarker(dir);
    seriesWithNotice(dir, count);
    callsDuring(dir, (follower, clock, calls) => {
      follower.poll();
      clock.advance(registryStaleMs + registryRefreshMs);
      follower.poll();
      calls.reset();
      follower.poll();
      assert.deepEqual(calls.names(), ["readFile", "list", "list"], `${count} series`);
    });
  }
});

test("a retired series that writes again is read within one registry refresh", (t) => {
  const dir = journalDir(t);
  writeMarker(dir);
  const w = openSeries(dir, "sleeper");
  const { follower, clock, batches, settings } = build(dir);
  t.after(() => follower.close());
  const { registryStaleMs, registryRefreshMs } = settings.journal;
  follower.poll();
  clock.advance(registryStaleMs + registryRefreshMs);
  follower.poll(); // retired by now
  writeRegistry(dir, "sleeper", { refreshedAt: clock.now(), dropped: 0 });
  w.append(notice(mailboxName(1)));
  follower.poll();
  assert.deepEqual(mailboxes(last(batches)), [], "the registry was read less than a refresh ago");
  clock.advance(registryRefreshMs);
  follower.poll();
  assert.deepEqual(mailboxes(last(batches)), [mailboxName(1)]);
});
