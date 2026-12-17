import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ID, LIMITS, seriesDir, wrapFs } from "../../test/support/journal-fixtures.ts";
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
