// Agreement of the journal shadow's counters when a writer process ends or rotates (#274, design
// section 13 slice 6): a clean close, a hard kill mid-burst and rotation during a burst. The case of
// a writer that drops notices and exits within journal.noticeGraceMs is #271's. The harness and its
// determinism argument are in support/journal-agreement.ts.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { mailboxDirName } from "../src/store/paths.ts";
import {
  assertAgreement,
  cleanup,
  owner,
  SCOPE,
  settings,
  state,
  writer,
} from "./support/journal-agreement.ts";
import { readJournal, readRegistry } from "./support/journal-notices.ts";

after(cleanup);

test("a writer that closes before exiting: its queued notices are flushed and matched", async () => {
  const o = owner();
  const w = writer(o.dataRoot, "host-a");
  const labels = ["close-1", "close-2", "close-3", "close-4", "close-5"];
  // Synchronous writes and close() on one turn: no drain ran before close, so close() writes them all.
  const reply = await w.send({
    cmd: "close",
    ops: labels.map((l) => state(l, 1)),
  });
  await new Promise<void>((resolve) =>
    w.child.exitCode === null ? w.child.once("exit", () => resolve()) : resolve(),
  );
  o.compare(true);
  // Each label is a mailbox the walk first sees after the baseline: one `other` unit each.
  assertAgreement(o.settle(), labels.length);
  assert.equal(o.observed(), labels.length);
  const before = reply["before"] as { written: number };
  const closed = reply["after"] as { written: number; dropped: number };
  assert.equal(before.written, 0, "nothing was appended before close");
  assert.equal(closed.written, labels.length, JSON.stringify(reply));
  assert.equal(closed.dropped, 0, JSON.stringify(reply));
  assert.deepEqual(readRegistry(o.dataRoot), [], "a clean close removes the presence record");
});

// A hard-killed writer's record stays live with no drops and state "open"; its series lock, still
// held by its dead pid, proves it dead, so the queued burst it lost is not blamed on an older build
// (#291).
test("a writer killed mid-burst: its misses are not counted unannounced while its registry record is live", async () => {
  const o = owner();
  const w = writer(o.dataRoot, "host-a");
  // The first write opens the series and writes the presence record.
  await w.send({ cmd: "write", flush: true, ops: [state("kill-0", 1)] });
  o.compare(true);
  const burst = ["kill-1", "kill-2", "kill-3", "kill-4"];
  const blocked = await w.send({
    cmd: "block",
    ops: burst.map((l) => state(l, 1)),
  });
  assert.equal(blocked.stats!.written, 1, "the burst is still queued");
  await w.killed();
  assert.equal(
    readJournal(o.dataRoot).flatMap((s) => s.notices).length,
    1,
    "its queue died with it",
  );
  // Each burst label is a mailbox first seen by the walk: one `other` unit each.
  assert.deepEqual(
    o.compare(true).map((c) => c.changes),
    burst.map(() => ["other"]),
    "the walk found the burst",
  );
  const stats = o.settle();
  const [record] = readRegistry(o.dataRoot);
  assert.ok(record, "the killed writer's presence record stays");
  assert.ok(
    o.clock.now() - (record["refreshedAt"] as number) <= settings.journal.registryStaleMs,
    "and is live when the comparisons settle",
  );
  assert.equal(stats.matched, 1, JSON.stringify(stats));
  assert.equal(stats.unannounced, 0, JSON.stringify(stats));
  assert.equal(stats.unattributed, burst.length, JSON.stringify(stats));
});

test("a live writer's record does not excuse a change nobody announced (#291 negative control)", async () => {
  const o = owner();
  const w = writer(o.dataRoot, "host-a");
  await w.send({ cmd: "write", flush: true, ops: [state("live-0", 1)] });
  o.compare(true);
  // A writer without the hook (an older build) makes a mailbox; the live writer's series lock
  // names a process that is alive, so nothing explains the miss.
  mkdirSync(join(o.dataRoot, "mailboxes", mailboxDirName(SCOPE, "unannounced")));
  assert.deepEqual(
    o.compare(true).map((c) => c.changes),
    [["other"]],
  );
  const stats = o.settle();
  assert.equal(w.child.exitCode, null, "the writer is still alive when the miss settles");
  assert.equal(stats.matched, 1, JSON.stringify(stats));
  assert.equal(stats.unannounced, 1, JSON.stringify(stats));
  assert.equal(stats.unattributed, 0, JSON.stringify(stats));
  await w.killed();
});

test("a killed writer of another host is not proven dead here: its lost queue counts unannounced (#291 residual)", async () => {
  const o = owner();
  // The owner is host-a; this writer's pid means nothing on host-a, though here it runs alongside.
  const w = writer(o.dataRoot, "host-b");
  await w.send({ cmd: "write", flush: true, ops: [state("far-0", 1)] });
  o.compare(true);
  const burst = ["far-1", "far-2", "far-3"];
  const blocked = await w.send({ cmd: "block", ops: burst.map((l) => state(l, 1)) });
  assert.equal(blocked.stats!.written, 1, "the burst is still queued");
  await w.killed();
  assert.equal(o.compare(true).length, burst.length, "the walk found the burst");
  const stats = o.settle();
  const [record] = readRegistry(o.dataRoot);
  assert.equal(record?.["hostId"], "host-b");
  assert.equal(stats.matched, 1, JSON.stringify(stats));
  assert.equal(stats.unannounced, burst.length, JSON.stringify(stats));
  assert.equal(stats.unattributed, 0, JSON.stringify(stats));
});

test("rotation by a small segment size during a burst: no gap, no lost notice", async () => {
  const o = owner();
  // A segment holds about twenty notices, so the burst rotates several times while the reader
  // reads. Reading during the burst changes only when a notice is read, not what is counted.
  const w = writer(o.dataRoot, "host-a", {
    frameMaxBytes: 1024,
    segmentMaxBytes: 4096,
  });
  const COMMANDS = 24;
  const PER_COMMAND = 5;
  let done = false;
  const sent = Promise.all(
    Array.from({ length: COMMANDS }, (_, c) =>
      w.send({
        cmd: "write",
        flush: true,
        ops: Array.from({ length: PER_COMMAND }, (_, i) => state(`rot-${c}-${i}`, 1)),
      }),
    ),
  ).finally(() => (done = true));
  // The reader polls while the writer appends and rotates.
  let polls = 0;
  while (!done) {
    o.shadow.poll();
    polls++;
    await new Promise((resolve) => setImmediate(resolve));
  }
  const replies = await sent;
  const last = replies[replies.length - 1]!.stats as unknown as {
    written: number;
    dropped: number;
    rotations: number;
  };
  const total = COMMANDS * PER_COMMAND;
  assert.equal(last.written, total, JSON.stringify(last));
  assert.equal(last.dropped, 0);
  const [series] = readJournal(o.dataRoot);
  assert.ok(series!.segments.length >= 4, `rotated: ${series!.segments.length} segments`);
  assert.equal(last.rotations, series!.segments.length - 1);
  assert.ok(polls > 1, "the reader polled during the burst");
  o.compare(true);
  // Each of the `total` state writes made a mailbox the walk first sees: one `other` unit each.
  assertAgreement(o.settle(), total);
  assert.equal(o.observed(), total);
  await w.killed();
});
