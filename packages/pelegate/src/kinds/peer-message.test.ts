import assert from "node:assert/strict";
import test from "node:test";
import { Value } from "typebox/value";
import type { PeerMessageRecord } from "../ports/records.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { peerMessage } from "./peer-message.ts";
import { KINDS } from "./registry.ts";

const valid: PeerMessageRecord = {
  version: 1,
  id: "11111111-1111-4111-8111-111111111111",
  runId: "aaaaaaaa-0000-4000-8000-000000000001",
  ownerSessionId: "aaaaaaaa-0000-4000-8000-000000000001",
  scopeId: "aaaaaaaa-0000-4000-8000-000000000001",
  label: "API work (main)",
  terminalId: "t3",
  createdAt: 1700000000000,
  kind: "peerMessage",
  fromSessionId: "aaaaaaaa-0000-4000-8000-000000000001",
  fromName: "API work (main)",
  fromCwd: "/work/api",
  toSessionId: "bbbbbbbb-0000-4000-8000-000000000002",
  text: "hello",
};

test("peerMessage: a valid record passes; a display name need not be an agent label", () => {
  assert.equal(Value.Check(peerMessage.schema, valid), true);
});

test("peerMessage: negative controls, missing, empty, extra and wrong-kind fields fail", () => {
  const { toSessionId: _t, ...missing } = valid;
  assert.equal(Value.Check(peerMessage.schema, missing), false, "missing toSessionId");
  assert.equal(Value.Check(peerMessage.schema, { ...valid, text: "" }), false, "empty text");
  assert.equal(Value.Check(peerMessage.schema, { ...valid, extra: 1 }), false, "extra field");
  assert.equal(Value.Check(peerMessage.schema, { ...valid, kind: "steer" }), false, "kind");
  assert.equal(Value.Check(peerMessage.schema, { ...valid, id: "nope" }), false, "id not a uuid");
});

test("peerMessage: storage uses the peers.* limits and a prefix no core kind uses", () => {
  const settings = DEFAULTS as unknown as Record<string, Record<string, unknown>>;
  for (const key of [peerMessage.storage.sizeLimitKey, peerMessage.storage.bodyLimitKey!]) {
    const [section, field] = key.split(".");
    assert.equal(section, "peers");
    assert.equal(typeof settings[section!]![field!], "number", key);
  }
  assert.equal(peerMessage.storage.directory, "inbox");
  const core = KINDS.filter((k) => k !== peerMessage);
  assert.equal(core.length, KINDS.length - 1, "the registry holds peerMessage exactly once");
  assert.ok(core.every((k) => k.storage.prefix !== peerMessage.storage.prefix));
  assert.ok(core.every((k) => k.storage.directory !== peerMessage.storage.directory));
  assert.deepEqual(peerMessage.delivery, {
    recipient: "peer",
    injection: "notify",
    dedupeById: true,
    ack: "none",
    retention: "processed",
    wake: true,
  });
});
