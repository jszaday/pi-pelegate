// readMailboxView reads each side's processed file once, however many records it examines.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  agentState,
  countReads,
  request,
  storeWorkspace,
  uuid,
  type StoreWorkspace,
} from "../../test/support/store-fixtures.ts";
import { readMailboxView } from "./status-facts.ts";

let ws: StoreWorkspace;
beforeEach(() => {
  ws = storeWorkspace();
});
afterEach(() => ws.cleanup());

test("a view over a few hundred processed records reads the processed file once", async (t) => {
  const mailbox = ws.store.locate("scope-session", "worker");
  const state = agentState({ activeRequestId: uuid(1000) });
  ws.store.writeState(mailbox, state);
  const RETAINED = 300;
  for (let n = 1; n <= RETAINED; n++) {
    await ws.store.append(mailbox, "request", request(n));
    await ws.store.markProcessed(mailbox, "child", request(n).id);
  }
  const counter = countReads(t, "processed-child.json");
  try {
    const view = readMailboxView(ws.store, ws.settings, mailbox, state);
    assert.equal(view.facts.unacknowledged, undefined, "every record was acknowledged");
    assert.equal(counter.reads.length, 1, "one snapshot, not one read per record");
  } finally {
    counter.stop();
  }
});

test("a record the child has not processed is still reported as unacknowledged", async () => {
  const mailbox = ws.store.locate("scope-session", "worker");
  const state = agentState({ activeRequestId: uuid(1000) });
  ws.store.writeState(mailbox, state);
  await ws.store.append(mailbox, "request", request(1));
  await ws.store.append(mailbox, "request", request(2));
  await ws.store.markProcessed(mailbox, "child", request(1).id);
  const view = readMailboxView(ws.store, ws.settings, mailbox, state);
  assert.equal(view.facts.unacknowledged?.id, request(2).id);
});
