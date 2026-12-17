import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ID, LIMITS, READ_LIMITS, seriesDir, wrapFs } from "../../test/support/journal-fixtures.ts";
import { JournalError } from "./errors.ts";
import {
  FRAME_PREFIX_BYTES,
  decodeFrame,
  encodeFrame,
  encodeJsonBody,
  parseHeader,
  parseJsonObject,
  segmentName,
} from "./format.ts";
import { nodeJournalFs } from "./fs.ts";
import { SeriesReader } from "./reader.ts";
import { SeriesWriter } from "./writer.ts";

const open = (dir: string, extra: Partial<Parameters<typeof SeriesWriter.open>[0]> = {}) =>
  SeriesWriter.open({ dir, ...ID, limits: LIMITS, ...extra });

/** Every frame body of a segment file, strictly: a gap or a torn tail fails the helper. */
function strictBodies(path: string): Record<string, unknown>[] {
  const buf = readFileSync(path);
  const out: Record<string, unknown>[] = [];
  let at = 0;
  while (at < buf.length) {
    const d = decodeFrame(buf, at, LIMITS.frameMaxBytes);
    assert.equal(d.kind, "frame", `valid frame at ${at} of ${path}`);
    if (d.kind !== "frame") break;
    out.push(parseJsonObject(d.body)!);
    at = d.next;
  }
  return out;
}

test("open: segment 1 holds a valid header naming epoch, host, series and segment, and no temporary file stays", (t) => {
  const dir = seriesDir(t);
  const w = open(dir);
  const [head] = strictBodies(join(dir, segmentName(1)));
  const parsed = parseHeader(Buffer.from(JSON.stringify(head)));
  assert.ok(parsed.ok);
  assert.deepEqual(
    { ...ID, segment: 1, previous: null },
    {
      epoch: parsed.header.epoch,
      host: parsed.header.host,
      series: parsed.header.series,
      segment: parsed.header.segment,
      previous: parsed.header.previous,
    },
  );
  assert.deepEqual(readdirSync(dir), [segmentName(1)]);
  assert.equal(w.size, statSync(join(dir, segmentName(1))).size);
  w.close();
});

test("append: frames land at the returned offsets and read back in order", (t) => {
  const dir = seriesDir(t);
  const w = open(dir);
  const a = w.append({ k: "created", n: 1 });
  const b = w.append({ k: "state", n: 2 });
  assert.equal(b.offset, a.offset + a.length);
  const bytes = readFileSync(join(dir, segmentName(1)));
  const at = decodeFrame(bytes, b.offset, LIMITS.frameMaxBytes);
  assert.equal(at.kind === "frame" && parseJsonObject(at.body)?.n, 2);
  assert.deepEqual(strictBodies(join(dir, segmentName(1))).slice(1), [
    { k: "created", n: 1 },
    { k: "state", n: 2 },
  ]);
  assert.equal(w.size, bytes.length);
});

test("the frame cap: a body at the cap is appended, one byte over is refused and the file is untouched", (t) => {
  const dir = seriesDir(t);
  const w = open(dir);
  const pad = (n: number) => {
    const base = JSON.stringify({ p: "" }).length;
    return { p: "x".repeat(n - base) };
  };
  const exact = pad(LIMITS.frameMaxBytes);
  assert.equal(encodeJsonBody(exact).length, LIMITS.frameMaxBytes);
  const ok = w.append(exact);
  assert.equal(ok.length, FRAME_PREFIX_BYTES + LIMITS.frameMaxBytes);
  const before = readFileSync(join(dir, segmentName(w.segment)));
  assert.throws(
    () => w.append(pad(LIMITS.frameMaxBytes + 1)),
    (e) => e instanceof JournalError && e.code === "frame-too-large",
  );
  assert.deepEqual(readFileSync(join(dir, segmentName(w.segment))), before);
  assert.equal(w.size, before.length);
});

test("a short write is followed by the WHOLE frame again, never the remainder, and the offset is the whole frame's", (t) => {
  const dir = seriesDir(t);
  let shorts = 1;
  const fs = wrapFs({
    write: (fd, data) => {
      if (data.length > FRAME_PREFIX_BYTES + 5 && shorts-- > 0) {
        return nodeJournalFs.write(fd, data.subarray(0, FRAME_PREFIX_BYTES + 3)); // a torn prefix
      }
      return nodeJournalFs.write(fd, data);
    },
  });
  const w = open(dir, { fs });
  const headerEnd = w.size;
  const notice = { k: "record", dir: "a".repeat(32) };
  const frame = encodeFrame(encodeJsonBody(notice), LIMITS.frameMaxBytes);
  const res = w.append(notice);
  const bytes = readFileSync(join(dir, segmentName(1))).subarray(headerEnd);
  const torn = frame.subarray(0, FRAME_PREFIX_BYTES + 3);
  assert.deepEqual(bytes, Buffer.concat([torn, frame]), "torn prefix, then the whole frame");
  assert.equal(res.offset, headerEnd + torn.length);
  assert.equal(w.size, headerEnd + torn.length + frame.length);
  assert.equal(res.length, frame.length);
});

test("a write that never completes fails after the attempts with the cause and the action", (t) => {
  const dir = seriesDir(t);
  let calls = 0;
  const fs = wrapFs({
    write: (fd, data) => {
      calls++;
      return nodeJournalFs.write(fd, data.subarray(0, 1));
    },
  });
  const w = open(dir, { fs });
  assert.throws(
    () => w.append({ k: "x" }),
    (e) =>
      e instanceof JournalError &&
      e.code === "short-write" &&
      /free space|data root/.test(e.message),
  );
  assert.equal(calls, LIMITS.appendAttempts);
});

test("rotation: the next segment is published with a new header, the old one is never touched again", (t) => {
  const dir = seriesDir(t);
  const w = open(dir);
  const big = { p: "x".repeat(900) };
  let first = readFileSync(join(dir, segmentName(1)));
  let r = w.append(big);
  while (r.segment === 1) {
    first = readFileSync(join(dir, segmentName(1)));
    r = w.append(big); // until one does not fit segment 1 any more
  }
  assert.equal(r.segment, 2);
  assert.equal(r.offset > 0, true);
  assert.deepEqual(
    readFileSync(join(dir, segmentName(1))),
    first,
    "a rotated segment never changes",
  );
  const [h2] = strictBodies(join(dir, segmentName(2)));
  const parsed = parseHeader(Buffer.from(JSON.stringify(h2)));
  assert.ok(parsed.ok && parsed.header.segment === 2 && parsed.header.previous === segmentName(1));
  assert.ok(parsed.ok && parsed.header.epoch === ID.epoch && parsed.header.series === ID.series);
  assert.equal(existsSync(join(dir, segmentName(2) + ".tmp")), false);
});

test("compaction keeps retainedSegments and removes only older ones of this series", (t) => {
  const dir = seriesDir(t);
  const w = open(dir);
  const big = { p: "x".repeat(900) };
  for (let i = 0; i < 24; i++) w.append(big);
  assert.ok(w.segment >= 4, `rotated a few times: ${w.segment}`);
  const names = readdirSync(dir).sort();
  assert.deepEqual(names, [segmentName(w.segment - 1), segmentName(w.segment)]);
});

test("a rotation that fails keeps appending to the current segment and raises one issue until it recovers", (t) => {
  const dir = seriesDir(t);
  let broken = true;
  const issues: string[] = [];
  const fs = wrapFs({
    link: (from, to) => {
      if (broken) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      nodeJournalFs.link(from, to);
    },
  });
  // SeriesWriter.open links segment 1 too, so break links only after open
  broken = false;
  const w = open(dir, { fs, onIssue: (m) => issues.push(m) });
  broken = true;
  const big = { p: "x".repeat(900) };
  for (let i = 0; i < 8; i++) w.append(big);
  assert.equal(w.segment, 1, "stayed on segment 1");
  assert.equal(issues.length, 1, "one issue per episode, not one per append");
  assert.match(issues[0]!, /no space left|free disk space/i);
  assert.ok(w.size > LIMITS.segmentMaxBytes, "segment 1 grew past the soft limit");
  strictBodies(join(dir, segmentName(1))); // still entirely valid frames
  broken = false;
  w.append(big);
  assert.equal(w.segment, 2, "rotates once the disk allows");
  broken = true;
  for (let i = 0; i < 8; i++) w.append(big);
  assert.equal(issues.length, 2, "a new episode raises a new issue");
});

test("a second writer on a taken series refuses with the cause and the action", (t) => {
  const dir = seriesDir(t);
  open(dir).close();
  assert.throws(
    () => open(dir),
    (e) => e instanceof JournalError && e.code === "segment-exists" && /one writer/.test(e.message),
  );
});

test("limits that cannot hold a header and a full notice are refused (sums against caps)", (t) => {
  const dir = seriesDir(t);
  const need = 2 * (FRAME_PREFIX_BYTES + LIMITS.frameMaxBytes);
  open(dir, { limits: { ...LIMITS, segmentMaxBytes: need } }).close();
  assert.throws(
    () => open(seriesDir(t), { limits: { ...LIMITS, segmentMaxBytes: need - 1 } }),
    (e) =>
      e instanceof JournalError &&
      e.code === "bad-limits" &&
      /journal\.segmentMaxBytes/.test(e.message),
  );
  assert.throws(
    () => open(seriesDir(t), { limits: { ...LIMITS, retainedSegments: 1 } }),
    /retainedSegments/,
  );
  assert.throws(() => open(seriesDir(t), { limits: { ...LIMITS, appendAttempts: 0 } }), /attempts/);
  assert.throws(
    () => open(seriesDir(t), { host: "a/b" }),
    (e) => e instanceof JournalError && e.code === "bad-identity",
  );
});

test("a rotation that fails after its link publishes the successor: the writer adopts it on the next append and loses no notice a caller was told succeeded", (t) => {
  const dir = seriesDir(t);
  let failOpen = 0;
  const fs = wrapFs({
    openAppend: (path) => {
      if (failOpen > 0 && path.endsWith(segmentName(2))) {
        failOpen--;
        throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      }
      return nodeJournalFs.openAppend(path);
    },
  });
  const w = open(dir, { fs });
  failOpen = 1;
  const big = (n: number) => ({ n, p: "x".repeat(900) });
  const accepted: number[] = [];
  const errors: JournalError[] = [];
  const r = new SeriesReader({ dir, ...ID, limits: READ_LIMITS });
  const seen: unknown[] = [];
  let gaps = 0;
  for (let n = 1; n <= 12; n++) {
    try {
      w.append(big(n));
      accepted.push(n);
    } catch (e) {
      assert.ok(e instanceof JournalError);
      errors.push(e);
    }
    const got = r.poll(); // a live reader, so compaction of old segments cannot hide a loss
    seen.push(...got.frames.map((f) => f.body.n));
    gaps += got.gaps.length;
  }
  assert.equal(errors.length, 1, "one append reports the failed adoption");
  assert.equal(errors[0]!.code, "rotation-incomplete");
  assert.match(errors[0]!.message, /next append retries/);
  assert.equal(accepted.length, 11);
  assert.deepEqual(
    seen,
    accepted,
    "every notice a caller was told succeeded is read, once, in order",
  );
  assert.equal(gaps, 0);
});

test("a rotation whose adoption keeps failing never writes to the old segment", (t) => {
  const dir = seriesDir(t);
  let broken = false;
  const fs = wrapFs({
    openAppend: (path) => {
      if (broken && path.endsWith(segmentName(2)))
        throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
      return nodeJournalFs.openAppend(path);
    },
  });
  const w = open(dir, { fs });
  broken = true;
  const big = { p: "x".repeat(900) };
  let lastOk = 0;
  for (let i = 0; i < 6; i++) {
    try {
      w.append({ ...big, i });
      lastOk = i;
    } catch (e) {
      assert.ok(e instanceof JournalError && e.code === "rotation-incomplete");
    }
  }
  const seg1 = readFileSync(join(dir, segmentName(1)));
  const afterRotation = seg1.length;
  broken = false;
  w.append({ ...big, i: 99 });
  assert.equal(
    readFileSync(join(dir, segmentName(1))).length,
    afterRotation,
    "segment 1 was not written after n + 1 was published",
  );
  assert.equal(w.segment, 2);
  assert.ok(lastOk >= 0);
});

test("close is idempotent even when the descriptor close throws, and append after close is a journal error", (t) => {
  const dir = seriesDir(t);
  let closes = 0;
  const fs = wrapFs({
    close: (fd) => {
      closes++;
      nodeJournalFs.close(fd);
      throw Object.assign(new Error("input/output error"), { code: "EIO" });
    },
  });
  const w = open(dir, { fs });
  assert.throws(() => w.close(), /input\/output/);
  w.close(); // must not close the same fd number again: it may belong to someone else now
  assert.equal(closes, 1);
  assert.throws(
    () => w.append({ n: 1 }),
    (e) => e instanceof JournalError && e.code === "closed" && /Open a new/.test(e.message),
  );
});

test("a file-system error while appending is a journal error with the cause and the action", (t) => {
  const dir = seriesDir(t);
  const fs = wrapFs({
    write: () => {
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    },
  });
  const w = open(dir, { fs });
  assert.throws(
    () => w.append({ n: 1 }),
    (e) =>
      e instanceof JournalError &&
      e.code === "io" &&
      /no space left/.test(e.message) &&
      /Free disk space/.test(e.message) &&
      (e.cause as { code?: string }).code === "ENOSPC",
  );
});

test("rotation happens only when the frame does not fit: a segment filled to exactly segmentMaxBytes stays", (t) => {
  const probe = open(seriesDir(t));
  const header = probe.size;
  probe.close();
  const bodyBytes = 990;
  const frame = FRAME_PREFIX_BYTES + bodyBytes;
  const notice = { p: "x".repeat(bodyBytes - JSON.stringify({ p: "" }).length) };
  assert.equal(encodeJsonBody(notice).length, bodyBytes);
  const limits = { ...LIMITS, segmentMaxBytes: header + 2 * frame };
  assert.ok(limits.segmentMaxBytes >= 2 * (FRAME_PREFIX_BYTES + limits.frameMaxBytes));
  const w = open(seriesDir(t), { limits });
  assert.equal(w.append(notice).segment, 1);
  assert.equal(w.append(notice).segment, 1, "exactly full is not over the limit");
  assert.equal(w.size, limits.segmentMaxBytes);
  assert.equal(w.append(notice).segment, 2, "one frame more rotates");
});

test("a temp-name cleanup that fails after the link published the successor does not strand the writer", (t) => {
  const dir = seriesDir(t);
  let failTemp = false;
  const fs = wrapFs({
    unlink: (path) => {
      if (failTemp && path.endsWith(".tmp"))
        throw Object.assign(new Error("input/output error"), { code: "EIO" });
      nodeJournalFs.unlink(path);
    },
  });
  const w = open(dir, { fs });
  failTemp = true;
  const r = new SeriesReader({ dir, ...ID, limits: READ_LIMITS });
  const seen: unknown[] = [];
  for (let n = 1; n <= 14; n++) {
    w.append({ n, p: "x".repeat(900) }); // none may throw
    seen.push(...r.poll().frames.map((f) => f.body.n));
  }
  assert.deepEqual(
    seen,
    Array.from({ length: 14 }, (_, i) => i + 1),
  );
  assert.ok(w.segment >= 3);
});

test("a first open that fails after its link is retryable: the retry opens a new writer, not a segment-exists error", (t) => {
  const dir = seriesDir(t);
  let fail = true;
  const fs = wrapFs({
    openAppend: (path) => {
      if (fail) {
        fail = false;
        throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      }
      return nodeJournalFs.openAppend(path);
    },
  });
  assert.throws(
    () => open(dir, { fs }),
    (e) =>
      e instanceof JournalError &&
      e.code === "rotation-incomplete" &&
      /too many open files/.test(e.message),
  );
  const w = open(dir, { fs });
  assert.equal(w.append({ n: 1 }).segment, 1);
});
