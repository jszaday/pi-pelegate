// recordNames lists the names of the records `list` would return, from directory listings alone.

import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  agentState,
  countReads,
  request,
  result,
  storeWorkspace,
  uuid,
  type StoreWorkspace,
} from "../../test/support/store-fixtures.ts";

let ws: StoreWorkspace;
beforeEach(() => {
  ws = storeWorkspace();
});
afterEach(() => ws.cleanup());

const RECORD_FILE = /\/\d+-[a-z-]+-[0-9a-f-]+\.json$/;

test("recordNames names the records in list order and opens no record file", async (t) => {
  const mailbox = ws.store.locate("scope-session", "worker");
  ws.store.writeState(mailbox, agentState());
  await ws.store.append(mailbox, "request", request(1));
  await ws.store.append(mailbox, "request", request(2));
  await ws.store.append(mailbox, "result", result(3, request(1).id));
  const kinds = ["request", "result"] as const;
  const counter = countReads(t, ".json");
  try {
    const names = ws.store.recordNames(mailbox, kinds);
    assert.equal(counter.reads.filter((f) => RECORD_FILE.test(f)).length, 0, "no record was read");
    const listed = ws.store.list(mailbox, kinds);
    assert.deepEqual(
      names.map(({ kind, seq, id }) => ({ kind, seq, id })),
      listed.map((s) => ({ kind: s.record.kind, seq: s.seq, id: s.record.id })),
    );
    assert.ok(
      counter.reads.filter((f) => RECORD_FILE.test(f)).length >= 3,
      "negative control: list does read the records, so the counter can see a read",
    );
  } finally {
    counter.stop();
  }
});

test("recordNames names a damaged record that list would reject, and follows a deletion", async () => {
  const mailbox = ws.store.locate("scope-session", "worker");
  ws.store.writeState(mailbox, agentState());
  await ws.store.append(mailbox, "request", request(1));
  await ws.store.append(mailbox, "request", request(2));
  const [first] = ws.store.recordNames(mailbox, ["request"]);
  assert.equal(first?.id, uuid(1));
  const dir = join(mailbox, "to-child");
  const file = readdirSync(dir).find((n) => n.includes(uuid(2)))!;
  writeFileSync(join(dir, file), "{ not json");
  assert.throws(() => ws.store.list(mailbox, ["request"]), "list rejects the damaged record");
  assert.equal(ws.store.recordNames(mailbox, ["request"]).length, 2, "the name is still listed");
  ws.store.delete(mailbox, "request", uuid(1));
  assert.deepEqual(
    ws.store.recordNames(mailbox, ["request"]).map((n) => n.id),
    [uuid(2)],
  );
  assert.deepEqual(ws.store.recordNames(mailbox, ["steer"]), [], "only the asked kinds");
});

test("a name's read returns the record list returns and rejects a damaged one the same way", async () => {
  const mailbox = ws.store.locate("scope-session", "worker");
  ws.store.writeState(mailbox, agentState());
  await ws.store.append(mailbox, "request", request(1));
  await ws.store.append(mailbox, "request", request(2));
  const [first, second] = ws.store.recordNames(mailbox, ["request"]);
  assert.deepEqual(first?.read(), ws.store.list(mailbox, ["request"])[0]);
  const dir = join(mailbox, "to-child");
  const file = readdirSync(dir).find((n) => n.includes(uuid(2)))!;
  writeFileSync(join(dir, file), "{ not json");
  assert.throws(() => second?.read(), "the same rejection as list without onInvalid");
  ws.store.delete(mailbox, "request", uuid(1));
  assert.equal(
    first?.read(),
    undefined,
    "a record that vanished since the listing reads as undefined",
  );
});
