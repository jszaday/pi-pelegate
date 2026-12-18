import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFrame, encodeFrame, encodeJsonBody, parseJsonObject } from "./format.ts";
import { encodeNotice, parseNotice, scopeDigest, type Notice, type NoticeKind } from "./notice.ts";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const KINDS: NoticeKind[] = [
  "created",
  "state",
  "record",
  "processed",
  "deleted",
  "removed",
  "reset",
];

test("every kind round-trips through the encoder and the parser", () => {
  for (const kind of KINDS) {
    const notice: Notice = { kind, mailbox: MAILBOX, at: 1700000000000 };
    assert.deepEqual(parseNotice(encodeNotice(notice)), notice, kind);
  }
});

test("a record notice carries its kind directory, sequence, scope digest and gap", () => {
  const notice: Notice = {
    kind: "record",
    mailbox: MAILBOX,
    recordKind: "to-owner",
    seq: 42,
    scope: scopeDigest("session-1"),
    at: 5,
    gapUs: 130,
  };
  assert.deepEqual(parseNotice(encodeNotice(notice)), notice);
});

test("an encoded notice survives framing and stays far below the default frame cap", () => {
  const notice: Notice = {
    kind: "record",
    mailbox: MAILBOX,
    recordKind: "owner-message",
    seq: 9007199254740991,
    scope: scopeDigest("x"),
    at: 1700000000000,
    gapUs: 999999999,
  };
  const frame = encodeFrame(encodeJsonBody(encodeNotice(notice)), 4096);
  const decoded = decodeFrame(frame, 0, 4096);
  assert.equal(decoded.kind, "frame");
  if (decoded.kind !== "frame") return;
  assert.deepEqual(parseNotice(parseJsonObject(decoded.body)!), notice);
  assert.ok(frame.length < 256, `frame is ${frame.length} bytes`);
});

test("optional fields are left out of the body when absent", () => {
  const body = encodeNotice({ kind: "state", mailbox: MAILBOX, at: 1 });
  assert.deepEqual(Object.keys(body).sort(), ["at", "kind", "mailbox"]);
});

test("an unknown kind parses as unknown with its mailbox, so the reader re-reads that mailbox", () => {
  assert.deepEqual(parseNotice({ kind: "frobbed", mailbox: MAILBOX, at: 1 }), {
    kind: "unknown",
    mailbox: MAILBOX,
  });
});

test("a notice with no usable mailbox is unknown without a mailbox", () => {
  assert.deepEqual(parseNotice({ kind: "frobbed" }), { kind: "unknown" });
  assert.deepEqual(parseNotice({ kind: "state", mailbox: "../etc", at: 1 }), { kind: "unknown" });
  assert.deepEqual(parseNotice({ kind: "state", mailbox: 7, at: 1 }), { kind: "unknown" });
  assert.deepEqual(parseNotice({}), { kind: "unknown" });
});

test("a known kind with a malformed optional field is unknown, never half-trusted", () => {
  for (const bad of [
    { seq: -1 },
    { seq: 1.5 },
    { seq: "3" },
    { scope: 5 },
    { recordKind: 5 },
    { gapUs: -2 },
  ]) {
    assert.deepEqual(
      parseNotice({ kind: "record", mailbox: MAILBOX, at: 1, ...bad }),
      { kind: "unknown", mailbox: MAILBOX },
      JSON.stringify(bad),
    );
  }
});

test("unknown extra fields from a newer minor are ignored", () => {
  assert.deepEqual(parseNotice({ kind: "state", mailbox: MAILBOX, at: 3, future: { a: 1 } }), {
    kind: "state",
    mailbox: MAILBOX,
    at: 3,
  });
});

test("a missing or non-numeric time is unknown rather than guessed", () => {
  assert.deepEqual(parseNotice({ kind: "state", mailbox: MAILBOX }), {
    kind: "unknown",
    mailbox: MAILBOX,
  });
});

test("scopeDigest is short, stable, hex and distinguishes scope ids", () => {
  const a = scopeDigest("session-a");
  assert.match(a, /^[0-9a-f]{8}$/);
  assert.equal(a, scopeDigest("session-a"));
  assert.notEqual(a, scopeDigest("session-b"));
});
