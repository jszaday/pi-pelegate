import assert from "node:assert/strict";
import { appendFileSync, readFileSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  ID,
  LIMITS,
  READ_LIMITS,
  handSegment,
  seriesDir,
  wrapFs,
} from "../../test/support/journal-fixtures.ts";
import {
  FORMAT_MAJOR,
  FRAME_PREFIX_BYTES,
  encodeFrame,
  encodeJsonBody,
  makeHeader,
  segmentName,
} from "./format.ts";
import { nodeJournalFs } from "./fs.ts";
import { SeriesReader, type GapReason, type PollResult } from "./reader.ts";
import { SeriesWriter } from "./writer.ts";

const reader = (dir: string, extra: Partial<ConstructorParameters<typeof SeriesReader>[0]> = {}) =>
  new SeriesReader({ dir, ...ID, limits: READ_LIMITS, ...extra });
const writer = (dir: string, fs = nodeJournalFs) =>
  SeriesWriter.open({ dir, ...ID, limits: LIMITS, fs });
const ns = (r: PollResult) => r.frames.map((f) => f.body.n);
const reasons = (r: PollResult): GapReason[] => r.gaps.map((g) => g.reason);
const frameOf = (n: number) => encodeFrame(encodeJsonBody({ n }), LIMITS.frameMaxBytes);

test("a series first seen is read from byte 0 of its lowest segment, then only what is new", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  w.append({ n: 1 });
  w.append({ n: 2 });
  const r = reader(dir);
  const first = r.poll();
  assert.deepEqual(ns(first), [1, 2]);
  assert.deepEqual(first.gaps, []);
  assert.deepEqual(ns(r.poll()), [], "an idle pass returns nothing");
  w.append({ n: 3 });
  assert.deepEqual(ns(r.poll()), [3]);
  assert.deepEqual(r.poll().frames, []);
});

test("an absent series directory is an empty pass, not an error or a gap", (t) => {
  const dir = seriesDir(t);
  const out = reader(join(dir, "nowhere")).poll();
  assert.deepEqual([out.frames, out.gaps, out.discarded], [[], [], false]);
});

test("frames carry the offset a writer returned, so a notice has a stable identity", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  const a = w.append({ n: 1 });
  const got = reader(dir).poll();
  assert.deepEqual([got.frames[0]!.segment, got.frames[0]!.offset], [a.segment, a.offset]);
});

test("reading across a rotation delivers every notice once, in order", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  const r = reader(dir);
  const seen: unknown[] = [];
  for (let i = 1; i <= 30; i++) {
    w.append({ n: i, p: "x".repeat(300) });
    if (i % 7 === 0) seen.push(...ns(r.poll()));
  }
  seen.push(...ns(r.poll()));
  assert.deepEqual(
    seen,
    Array.from({ length: 30 }, (_, i) => i + 1),
  );
  assert.ok(w.segment >= 3);
});

test("a torn tail: the reader waits tailReopenAttempts passes on the same bytes, then reports one gap and moves past them", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  w.append({ n: 1 });
  const path = join(dir, segmentName(1));
  appendFileSync(path, frameOf(2).subarray(0, FRAME_PREFIX_BYTES + 1)); // a write that stops
  const r = reader(dir);
  const p1 = r.poll();
  assert.deepEqual(ns(p1), [1]);
  assert.deepEqual(p1.gaps, [], "pass 1 of 3");
  assert.deepEqual(r.poll().gaps, [], "pass 2 of 3");
  const p3 = r.poll();
  assert.deepEqual(reasons(p3), ["torn-tail"]);
  assert.equal(p3.gaps[0]!.skippedBytes, FRAME_PREFIX_BYTES + 1);
  assert.equal(p3.discarded, false, "a torn tail does not discard the cursor");
  assert.match(p3.gaps[0]!.message, /reconcile scan/);
  // the dead writer's torn bytes are paid once
  assert.deepEqual(r.poll(), { frames: [], gaps: [], discarded: false });
  appendFileSync(path, frameOf(3));
  assert.deepEqual(ns(r.poll()), [3], "later frames are read from past the torn bytes");
});

test("a torn tail that completes in time is delivered with no gap, and progress restarts the wait", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  const path = join(dir, segmentName(1));
  const f = encodeFrame(encodeJsonBody({ n: 5, p: "x".repeat(40) }), LIMITS.frameMaxBytes);
  appendFileSync(path, f.subarray(0, 12));
  const r = reader(dir);
  r.poll();
  r.poll();
  appendFileSync(path, f.subarray(12, 20)); // progress: the same frame, a different size
  assert.deepEqual(r.poll().gaps, [], "would have been the third pass; growth resets the count");
  r.poll();
  appendFileSync(path, f.subarray(20));
  const done = r.poll();
  assert.deepEqual(ns(done), [5]);
  assert.deepEqual(done.gaps, []);
  void w;
});

test("tailReopenAttempts of 1 declares the gap on first sight", (t) => {
  const dir = seriesDir(t);
  writer(dir);
  appendFileSync(join(dir, segmentName(1)), frameOf(2).subarray(0, 11));
  const out = reader(dir, { limits: { ...READ_LIMITS, tailReopenAttempts: 1 } }).poll();
  assert.deepEqual(reasons(out), ["torn-tail"]);
});

test("a corrupt frame mid-file is skipped by resynchronisation: the frames around it are delivered and the skip is a gap", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  w.append({ n: 1 });
  const bad = w.append({ n: 2 });
  w.append({ n: 3 });
  const path = join(dir, segmentName(1));
  const bytes = readFileSync(path);
  bytes[bad.offset + FRAME_PREFIX_BYTES + 1] ^= 0xff; // body byte: the checksum fails
  writeFileSync(path, bytes);
  const out = reader(dir).poll();
  assert.deepEqual(ns(out), [1, 3]);
  assert.deepEqual(reasons(out), ["corrupt"]);
  assert.deepEqual([out.gaps[0]!.offset, out.gaps[0]!.skippedBytes], [bad.offset, bad.length]);
  assert.equal(out.discarded, false);
});

test("an oversized claimed length is a bad frame, not a long read: the reader resynchronises past it", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  w.append({ n: 1 });
  const path = join(dir, segmentName(1));
  const evil = Buffer.from(frameOf(2));
  evil.writeUInt32LE(LIMITS.frameMaxBytes + 1, 2); // claims more than the cap
  appendFileSync(path, evil);
  appendFileSync(path, frameOf(3));
  const out = reader(dir).poll();
  assert.deepEqual(ns(out), [1, 3]);
  assert.deepEqual(reasons(out), ["corrupt"]);
  // negative control: the same claim at the cap is just a checksum failure over fewer bytes, still no frame
  assert.equal(
    out.frames.some((f) => f.body.n === 2),
    false,
  );
});

test("a short write by a live writer leaves its torn prefix mid-file: the whole re-appended frame is delivered once, the prefix is one gap", (t) => {
  const dir = seriesDir(t);
  let shorts = 1;
  const fs = wrapFs({
    write: (fd, data) =>
      data.length > FRAME_PREFIX_BYTES + 5 && shorts-- > 0
        ? nodeJournalFs.write(fd, data.subarray(0, FRAME_PREFIX_BYTES + 4))
        : nodeJournalFs.write(fd, data),
  });
  const w = writer(dir, fs);
  w.append({ n: 1 });
  w.append({ n: 2 }); // short once, then whole
  w.append({ n: 3 });
  const out = reader(dir).poll();
  assert.deepEqual(ns(out), [1, 2, 3]);
  assert.deepEqual(reasons(out), ["corrupt"]);
  assert.equal(out.gaps[0]!.skippedBytes, FRAME_PREFIX_BYTES + 4);
});

test("an epoch change on rotation is a gap that discards the cursor, and the new segment's notices are not delivered", (t) => {
  const dir = seriesDir(t);
  handSegment(dir, 1, [{ n: 1 }]);
  handSegment(dir, 2, [{ n: 2 }], { epoch: "e2" });
  const r = reader(dir);
  const out = r.poll();
  assert.deepEqual(ns(out), [1]);
  assert.deepEqual(reasons(out), ["epoch"]);
  assert.deepEqual([out.discarded, r.discarded], [true, true]);
  assert.match(out.gaps[0]!.message, /e2/);
  assert.deepEqual(
    r.poll(),
    { frames: [], gaps: [], discarded: true },
    "stays discarded until resumed",
  );
  // negative control: the same layout in one epoch is read through
  const same = seriesDir(t);
  handSegment(same, 1, [{ n: 1 }]);
  handSegment(same, 2, [{ n: 2 }]);
  const ok = reader(same).poll();
  assert.deepEqual([ns(ok), ok.gaps], [[1, 2], []]);
});

test("a deleted segment is a gap: the cursor's segment is gone", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  w.append({ n: 1, p: "x".repeat(900) });
  const r = reader(dir);
  assert.deepEqual(ns(r.poll()), [1]);
  unlinkSync(join(dir, segmentName(1)));
  w.append({ n: 2 });
  const out = r.poll();
  assert.deepEqual(reasons(out), ["missing-segment"]);
  assert.equal(out.discarded, true);
  // a reader that lagged behind compaction: starts at a cursor in a segment the writer removed
  const lag = seriesDir(t);
  const w2 = writer(lag);
  for (let i = 0; i < 24; i++) w2.append({ n: i, p: "x".repeat(900) });
  const behind = reader(lag, { cursor: { segment: 1, offset: 0 } }).poll();
  assert.deepEqual(reasons(behind), ["missing-segment"]);
});

test("an offset beyond the segment's end (a replaced or truncated file) is a gap", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  w.append({ n: 1 });
  w.append({ n: 2 });
  const r = reader(dir);
  r.poll();
  truncateSync(join(dir, segmentName(1)), 20);
  assert.deepEqual(reasons(r.poll()), ["offset-beyond-end"]);
});

test("a segment copied under another series, a wrong segment number, a bad header or another major is a gap that names the cause", (t) => {
  const cases: [string, Partial<ReturnType<typeof makeHeader>>, GapReason][] = [
    ["other series", { series: "other" }, "identity"],
    ["other host", { host: "other" }, "identity"],
    ["other segment number", { segment: 7 }, "identity"],
    ["other major", { major: FORMAT_MAJOR + 1 }, "version"],
    ["malformed", { host: "" }, "header"],
  ];
  for (const [label, over, want] of cases) {
    const dir = seriesDir(t);
    handSegment(dir, 1, [{ n: 1 }], over);
    const out = reader(dir).poll();
    assert.deepEqual(reasons(out), [want], label);
    assert.equal(out.discarded, true, label);
    assert.deepEqual(
      out.frames,
      [],
      `${label}: nothing is delivered from a segment that failed its header`,
    );
  }
  // negative control: a minor ahead of ours is read
  const dir = seriesDir(t);
  handSegment(dir, 1, [{ n: 1 }], { minor: 9 });
  assert.deepEqual(ns(reader(dir).poll()), [1]);
});

test("a segment with no readable header is a header gap once the tail wait is over", (t) => {
  const dir = seriesDir(t);
  writeFileSync(join(dir, segmentName(1)), Buffer.from("not a frame at all"));
  const r = reader(dir, { limits: { ...READ_LIMITS, tailReopenAttempts: 2 } });
  assert.deepEqual(r.poll().gaps, []);
  assert.deepEqual(reasons(r.poll()), ["header"]);
});

test("after a gap with nothing left to read there is no recorded end, and an absent directory has none", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  w.append({ n: 1 });
  const r = reader(dir);
  r.poll();
  unlinkSync(join(dir, segmentName(1)));
  w.append({ n: 2 });
  assert.equal(r.poll().discarded, true);
  assert.equal(r.recordedEnd(), undefined, "no segment left to record");
  assert.equal(
    reader(join(dir, "nowhere")).recordedEnd(),
    undefined,
    "an absent directory has no end",
  );
});

test("recordedEnd names the newest segment's size and resume reads only what follows", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  w.append({ n: 1 });
  w.append({ n: 2 });
  const r = reader(dir);
  const end = r.recordedEnd()!;
  assert.deepEqual(end, { segment: 1, offset: w.size });
  r.resume(end);
  w.append({ n: 3 });
  assert.deepEqual(ns(r.poll()), [3]);
  assert.equal(r.discarded, false);
});

test("non-segment files in the directory (temporary names) are ignored", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  w.append({ n: 1 });
  writeFileSync(join(dir, segmentName(2) + ".tmp"), "garbage");
  writeFileSync(join(dir, "notes.txt"), "garbage");
  assert.deepEqual(ns(reader(dir).poll()), [1]);
});

test("a file error mid-pass returns the frames already read with an io gap, and the next pass retries without loss", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  const big = (n: number) => ({ n, p: "x".repeat(900) });
  let n = 1;
  while (w.segment === 1) w.append(big(n++)); // fills segment 1 and rotates
  w.append(big(n++));
  const total = n - 1;
  let opens = 0;
  let failAt = 2; // the second open of segment 1 (the re-drain after N + 1 appeared)
  const fs = wrapFs({
    openRead: (path) => {
      if (path.endsWith(segmentName(1)) && ++opens === failAt) {
        throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      }
      return nodeJournalFs.openRead(path);
    },
  });
  const r = reader(dir, { fs });
  const first = r.poll();
  assert.deepEqual(reasons(first), ["io"]);
  assert.match(first.gaps[0]!.message, /too many open files/);
  assert.equal(first.discarded, false);
  assert.ok(first.frames.length > 0, "the frames of the first drain are returned, not dropped");
  failAt = 0;
  const rest = r.poll();
  const all = [...first.frames, ...rest.frames].map((f) => f.body.n);
  assert.deepEqual(
    all,
    Array.from({ length: total }, (_, i) => i + 1),
    "every notice exactly once",
  );
  assert.deepEqual(rest.gaps, []);
});

test("a segment entered mid-way is still checked against the epoch: a file replaced in place by another epoch's is a gap", (t) => {
  const dir = seriesDir(t);
  handSegment(dir, 1, [{ n: 1 }]);
  const r = reader(dir);
  assert.deepEqual(ns(r.poll()), [1]);
  // replaced in place with a longer foreign-epoch file: the offset is still inside it
  handSegment(dir, 1, [{ n: 7 }, { n: 8 }, { n: 9 }], { epoch: "e2" });
  const out = r.poll();
  assert.deepEqual(reasons(out), ["epoch"]);
  assert.deepEqual(out.frames, [], "nothing from the other epoch is delivered");
  assert.equal(out.discarded, true);
  // a resumed cursor mid-segment is checked too
  const headerEnd = (d: string) => reader(d).recordedEnd()!.offset;
  const dir2 = seriesDir(t);
  handSegment(dir2, 1, [], { epoch: "e2" });
  const at = headerEnd(dir2);
  handSegment(dir2, 1, [{ n: 1 }, { n: 2 }], { epoch: "e2" });
  const resumed = reader(dir2, { cursor: { segment: 1, offset: at } }).poll();
  assert.deepEqual(reasons(resumed), ["epoch"]);
  assert.deepEqual(resumed.frames, []);
  // negative control: the same resume in the right epoch reads on
  const ok = seriesDir(t);
  handSegment(ok, 1, [{ n: 1 }, { n: 2 }]);
  assert.deepEqual(ns(reader(ok, { cursor: { segment: 1, offset: at } }).poll()), [1, 2]);
});

test("resynchronisation starts at the byte after the failed magic: a frame right behind one stray byte is found", (t) => {
  const dir = seriesDir(t);
  writer(dir);
  const path = join(dir, segmentName(1));
  appendFileSync(path, Buffer.from([0x00]));
  appendFileSync(path, frameOf(1));
  appendFileSync(path, frameOf(2));
  const out = reader(dir).poll();
  assert.deepEqual(ns(out), [1, 2]);
  assert.deepEqual(reasons(out), ["corrupt"]);
  assert.equal(out.gaps[0]!.skippedBytes, 1);
});

test("poll rethrows an error that is not a file-system error instead of repeating it as an io gap", (t) => {
  const dir = seriesDir(t);
  writer(dir);
  const bug = wrapFs({
    size: () => {
      throw new TypeError("a bug, not an I/O failure");
    },
  });
  assert.throws(() => reader(dir, { fs: bug }).poll(), TypeError);
});

test("a cursor inside the header frame restarts the segment instead of reporting a damaged header", (t) => {
  const dir = seriesDir(t);
  const w = writer(dir);
  w.append({ n: 1 });
  const out = reader(dir, { cursor: { segment: 1, offset: 5 } }).poll();
  assert.deepEqual(out.gaps, []);
  assert.deepEqual(ns(out), [1]);
});
