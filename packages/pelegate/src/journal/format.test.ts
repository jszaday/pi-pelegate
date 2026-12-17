import assert from "node:assert/strict";
import { test } from "node:test";
import { JournalError } from "./errors.ts";
import {
  FORMAT_MAJOR,
  FRAME_PREFIX_BYTES,
  IDENTIFIER_MAX_BYTES,
  decodeFrame,
  encodeFrame,
  encodeHeaderBody,
  encodeJsonBody,
  findNextFrame,
  isIdentifier,
  makeHeader,
  parseHeader,
  parseJsonObject,
  parseSegmentName,
  segmentName,
} from "./format.ts";

const MAX = 1024;
const body = (n: number) => Buffer.from(JSON.stringify({ n }), "utf8");

test("round trip: a frame decodes to its body and the offset past it, at any offset", () => {
  const a = encodeFrame(body(1), MAX);
  const b = encodeFrame(body(2), MAX);
  const buf = Buffer.concat([Buffer.from("xx"), a, b]);
  const first = decodeFrame(buf, 2, MAX);
  assert.equal(first.kind, "frame");
  if (first.kind !== "frame") return;
  assert.deepEqual(parseJsonObject(first.body), { n: 1 });
  assert.equal(first.next, 2 + a.length);
  const second = decodeFrame(buf, first.next, MAX);
  assert.equal(second.kind === "frame" && second.next, buf.length);
});

test("a frame is magic, little-endian length, CRC-32 and body (the layout later slices freeze)", () => {
  const f = Buffer.from(encodeFrame(Buffer.from("123456789"), MAX));
  assert.deepEqual([...f.subarray(0, 2)], [0xd3, 0x4a]);
  assert.equal(f.readUInt32LE(2), 9);
  // The CRC-32 check value of "123456789" (the standard test vector), independent of the encoder.
  assert.equal(f.readUInt32LE(6), 0xcbf43926);
  assert.equal(f.subarray(FRAME_PREFIX_BYTES).toString(), "123456789");
});

test("a torn tail: every proper prefix of a frame is incomplete, never a bad frame or a short body", () => {
  const f = encodeFrame(body(7), MAX);
  for (let k = 0; k < f.length; k++) {
    assert.equal(decodeFrame(f.subarray(0, k), 0, MAX).kind, "incomplete", `prefix of ${k} bytes`);
  }
  assert.equal(decodeFrame(f, 0, MAX).kind, "frame");
});

test("a corrupt frame: a flipped body, checksum, length or magic byte is a bad frame with its reason", () => {
  const f = Buffer.from(encodeFrame(body(7), MAX));
  const flip = (at: number) => {
    const c = Buffer.from(f);
    c[at] = c[at]! ^ 0xff;
    return decodeFrame(c, 0, MAX);
  };
  assert.deepEqual(flip(FRAME_PREFIX_BYTES), { kind: "bad", reason: "crc" });
  assert.deepEqual(flip(6), { kind: "bad", reason: "crc" });
  assert.deepEqual(flip(0), { kind: "bad", reason: "magic" });
  assert.deepEqual(flip(1), { kind: "bad", reason: "magic" });
  // a changed length makes the frame incomplete or fails its checksum, never a frame
  assert.notEqual(flip(2).kind, "frame");
  assert.deepEqual(decodeFrame(Buffer.from([0x00]), 0, MAX), { kind: "bad", reason: "magic" });
});

test("the frame cap: a body of exactly frameMaxBytes round trips and one byte more is refused both ways", () => {
  const exact = Buffer.alloc(MAX, 0x61);
  const f = encodeFrame(exact, MAX);
  assert.equal(f.length, FRAME_PREFIX_BYTES + MAX, "the cap bounds the body, the prefix is extra");
  const dec = decodeFrame(f, 0, MAX);
  assert.equal(dec.kind === "frame" && dec.body.length, MAX);

  assert.throws(
    () => encodeFrame(Buffer.alloc(MAX + 1, 0x61), MAX),
    (e: unknown) =>
      e instanceof JournalError &&
      e.code === "frame-too-large" &&
      /journal\.frameMaxBytes/.test(e.message) &&
      /Shorten|raise/.test(e.message),
  );
  // a reader must not trust a longer claimed length: a hand-built frame claiming MAX + 1 is bad
  // even though its checksum is valid, and so is one whose claimed length is far beyond the buffer.
  const over = Buffer.from(encodeFrame(Buffer.alloc(MAX + 1, 0x61), MAX + 1));
  assert.deepEqual(decodeFrame(over, 0, MAX), { kind: "bad", reason: "length" });
  const huge = Buffer.from(f.subarray(0, FRAME_PREFIX_BYTES));
  huge.writeUInt32LE(0xffffffff, 2);
  assert.deepEqual(decodeFrame(huge, 0, MAX), { kind: "bad", reason: "length" });
  // zero length is never a frame
  const zero = Buffer.from(f.subarray(0, FRAME_PREFIX_BYTES));
  zero.writeUInt32LE(0, 2);
  assert.deepEqual(decodeFrame(zero, 0, MAX), { kind: "bad", reason: "length" });
  assert.throws(
    () => encodeFrame(Buffer.alloc(0), MAX),
    (e) => e instanceof JournalError && e.code === "empty-frame",
  );
});

test("a header of identifiers that would escape in JSON cannot exist, so the largest one stays under the smallest cap", () => {
  for (const hostile of ['a"b', "a\\b", "a\nb", "é".repeat(100)]) {
    assert.throws(() => makeHeader({ epoch: "e", host: hostile, series: "s" }, 1), JournalError);
  }
});

test("the largest header (maximal identifiers) fits the smallest frameMaxBytes the settings allow", () => {
  const long = "h".repeat(IDENTIFIER_MAX_BYTES);
  const header = makeHeader({ epoch: long, host: long, series: long }, 999999999999);
  const smallest = 1024; // journal.frameMaxBytes minimum, pinned against the settings in journal-settings.test.ts
  const size = encodeHeaderBody(header).length;
  assert.ok(size <= smallest, `largest header body is ${size} bytes`);
  assert.equal(
    decodeFrame(encodeFrame(encodeHeaderBody(header), smallest), 0, smallest).kind,
    "frame",
  );
});

test("resynchronisation scans from the byte after the failed magic and skips a false magic", () => {
  const good = encodeFrame(body(9), MAX);
  const garbage = Buffer.from([0x01, 0xd3, 0x02, 0xd3, 0x4a, 0x00]); // contains magic[0] and magic[0..1] without a valid frame
  const buf = Buffer.concat([garbage, good]);
  assert.equal(findNextFrame(buf, 0, MAX), garbage.length);
  assert.equal(
    findNextFrame(buf, garbage.length + 1, MAX),
    undefined,
    "past the frame start there is none",
  );
  assert.equal(findNextFrame(garbage, 0, MAX), undefined);
});

test("resynchronisation never yields a false frame from a body that embeds a frame prefix", () => {
  // The torn frame's body embeds the start of another frame; only a whole valid frame resynchronises.
  const inner = encodeFrame(body(3), MAX);
  const torn = Buffer.from(
    encodeFrame(
      Buffer.concat([Buffer.from('{"p":"'), inner.subarray(0, 12), Buffer.from('"}')]),
      MAX,
    ),
  );
  torn[FRAME_PREFIX_BYTES] = torn[FRAME_PREFIX_BYTES]! ^ 0xff;
  const next = encodeFrame(body(4), MAX);
  const buf = Buffer.concat([torn, next]);
  assert.equal(decodeFrame(buf, 0, MAX).kind, "bad");
  assert.equal(findNextFrame(buf, 1, MAX), torn.length);
});

test("segment names: zero padded, ordered, and nothing else parses (temporary files included)", () => {
  assert.equal(segmentName(1), "000000000001.seg");
  assert.equal(parseSegmentName(segmentName(12345)), 12345);
  for (const bad of [
    "000000000001.seg.tmp",
    "1.seg",
    "000000000000.seg",
    "x00000000001.seg",
    ".000000000002.seg.tmp",
  ]) {
    assert.equal(parseSegmentName(bad), undefined, bad);
  }
});

test("headers: round trip, unknown fields ignored, a newer minor accepted, another major refused with the cause", () => {
  const h = makeHeader({ epoch: "e", host: "h", series: "s" }, 3);
  assert.equal(h.previous, segmentName(2));
  assert.equal(makeHeader({ epoch: "e", host: "h", series: "s" }, 1).previous, null);
  const ok = parseHeader(encodeHeaderBody(h));
  assert.deepEqual(ok, { ok: true, header: h });
  const extended = encodeJsonBody({ ...h, minor: h.minor + 5, newField: { a: 1 } });
  const parsed = parseHeader(extended);
  assert.equal(parsed.ok && parsed.header.minor, h.minor + 5);
  const other = parseHeader(encodeJsonBody({ ...h, major: FORMAT_MAJOR + 1 }));
  assert.equal(!other.ok && other.reason, "version");
  assert.match(!other.ok ? other.message : "", /upgrade pelegate/);
  for (const broken of [
    { ...h, epoch: "" },
    { ...h, host: "a/b" },
    { ...h, series: 5 },
    { ...h, segment: 0 },
    { ...h, previous: "nope" },
    { ...h, minor: -1 },
    { ...h, major: "1" },
  ]) {
    const r = parseHeader(encodeJsonBody(broken as Record<string, unknown>));
    assert.equal(!r.ok && r.reason, "malformed", JSON.stringify(broken));
  }
  assert.equal(parseHeader(Buffer.from("not json")).ok, false);
  assert.equal(parseHeader(Buffer.from("[1]")).ok, false);
});

test("identifiers are directory names: bounded, no separators, no dot names", () => {
  assert.ok(isIdentifier("a".repeat(IDENTIFIER_MAX_BYTES)));
  for (const bad of [
    "",
    "a".repeat(IDENTIFIER_MAX_BYTES + 1),
    "a/b",
    "a\\b",
    ".",
    "..",
    "a\0b",
    "é".repeat(Math.floor(IDENTIFIER_MAX_BYTES / 2)), // within 255 bytes, but not ASCII
    'a"b',
    "a\nb",
    5,
    null,
  ]) {
    assert.equal(isIdentifier(bad), false, String(bad));
  }
  assert.throws(
    () => makeHeader({ epoch: "e", host: "../x", series: "s" }, 1),
    (e) => e instanceof JournalError && e.code === "bad-identity" && /host/.test(e.message),
  );
});

test("a body that is not valid UTF-8 JSON of an object is not a notice", () => {
  assert.equal(parseJsonObject(Buffer.from([0xff, 0xfe])), undefined);
  assert.equal(parseJsonObject(Buffer.from("3")), undefined);
  assert.equal(parseJsonObject(Buffer.from("null")), undefined);
  assert.deepEqual(parseJsonObject(Buffer.from('{"a":1}')), { a: 1 });
});
