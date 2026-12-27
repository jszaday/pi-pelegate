// readMailboxView reads each side's processed file once, however many records it examines.

import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import {
  agentState,
  countReads,
  request,
  result,
  storeWorkspace,
  uuid,
  type StoreWorkspace,
} from "../../test/support/store-fixtures.ts";
import { readMailboxView } from "./status-facts.ts";
import { MailboxRecordCache } from "./status-records.ts";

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

test("a late steer on an answered request is not unacknowledged, so it does not keep the agent open", async () => {
  const mailbox = ws.store.locate("scope-session", "worker");
  const state = agentState({ activeRequestId: uuid(1) });
  ws.store.writeState(mailbox, state);
  await ws.store.append(mailbox, "request", request(1));
  await ws.store.markProcessed(mailbox, "child", uuid(1));
  await ws.store.append(mailbox, "steer", {
    ...request(2),
    kind: "steer",
    requestId: uuid(1),
    text: "one more thing",
  });
  const unacknowledged = () =>
    readMailboxView(ws.store, ws.settings, mailbox, state).facts.unacknowledged;
  assert.equal(unacknowledged()?.id, uuid(2), "while the request is open it counts");
  await ws.store.append(mailbox, "result", result(3, uuid(1)));
  assert.equal(unacknowledged(), undefined);
});

// -- records before the last accepted one (#432) ------------------------------------------------

const directive = <K extends "steer" | "interrupt">(n: number, kind: K, runId?: string) => ({
  ...request(n),
  ...(runId !== undefined ? { runId } : {}),
  kind,
  requestId: uuid(1),
  text: `direction ${n}`,
});

const ack = (n: number, accepted = true) => ({
  recordId: uuid(n),
  accepted,
  acknowledgedAt: 1700000000000 + n,
});

/** An accepted and marked request, then an interrupt whose mark was never saved. */
async function unmarkedInterrupt(runId?: string) {
  const mailbox = ws.store.locate("scope-session", "worker");
  const state = agentState({ activeRequestId: uuid(1) });
  ws.store.writeState(mailbox, state);
  await ws.store.append(mailbox, "request", request(1));
  await ws.store.markProcessed(mailbox, "child", uuid(1));
  await ws.store.append(mailbox, "interrupt", directive(2, "interrupt", runId));
  const unacknowledged = (lastAck: ReturnType<typeof ack>) =>
    readMailboxView(ws.store, ws.settings, mailbox, { ...state, lastAck }).facts.unacknowledged?.id;
  return { mailbox, unacknowledged };
}

test("#432: an unmarked record sent before the last accepted one is acknowledged", async () => {
  const { mailbox, unacknowledged } = await unmarkedInterrupt();
  await ws.store.append(mailbox, "steer", directive(3, "steer"));
  assert.equal(unacknowledged(ack(3)), undefined);
});

test("#432 negative control: a record sent after the last accepted one is still unacknowledged", async () => {
  const { mailbox, unacknowledged } = await unmarkedInterrupt();
  await ws.store.append(mailbox, "steer", directive(3, "steer"));
  assert.equal(unacknowledged(ack(1)), uuid(2));
});

test("#432: a later refusal proves nothing, since stale records are refused first", async () => {
  const { mailbox, unacknowledged } = await unmarkedInterrupt();
  await ws.store.append(mailbox, "steer", directive(3, "steer"));
  assert.equal(unacknowledged(ack(3, false)), uuid(2));
});

for (const decision of ["approve", "revoke"] as const)
  test(`#432: an accepted ${decision} proves nothing, since it overtakes held records`, async () => {
    const { mailbox, unacknowledged } = await unmarkedInterrupt();
    const { version, id, runId, ownerSessionId, scopeId, label, createdAt } = request(3);
    await ws.store.append(mailbox, "approvalAnswer", {
      version,
      id,
      runId,
      ownerSessionId,
      scopeId,
      label,
      createdAt,
      kind: "approvalAnswer",
      requestId: uuid(1),
      decision,
      ...(decision === "approve" ? { approvalId: uuid(9) } : { toolName: "bash" }),
      decidedBy: "owner-session",
    });
    assert.equal(unacknowledged(ack(3)), uuid(2));
  });

test("#432: a record of an earlier run is not covered by this run's acknowledgements", async () => {
  const { mailbox, unacknowledged } = await unmarkedInterrupt(uuid(7));
  await ws.store.append(mailbox, "steer", directive(3, "steer"));
  assert.equal(unacknowledged(ack(3)), uuid(2));
});

// -- the record cache (#210) ------------------------------------------------------------------

const RECORD_FILE = /\/\d+-[a-z-]+-[0-9a-f-]+\.json$/;

function recordReads(t: TestContext) {
  const counter = countReads(t, ".json");
  return {
    count: () => counter.reads.filter((f) => RECORD_FILE.test(f)).length,
    reset: () => void counter.reads.splice(0),
    stop: counter.stop,
  };
}

test("a view built from the record cache equals a fresh one through appends, marks and removals", async () => {
  const mailbox = ws.store.locate("scope-session", "worker");
  const cache = new MailboxRecordCache();
  let state = agentState({ activeRequestId: uuid(1) });
  ws.store.writeState(mailbox, state);
  const same = (step: string) => {
    const cached = readMailboxView(ws.store, ws.settings, mailbox, state, cache);
    const fresh = readMailboxView(ws.store, ws.settings, mailbox, state);
    assert.deepEqual(cached, fresh, step);
    return cached;
  };
  same("empty mailbox");
  await ws.store.append(mailbox, "request", request(1));
  assert.equal(same("first request").facts.unacknowledged?.id, uuid(1));
  await ws.store.append(mailbox, "request", request(2, "second task"));
  await ws.store.append(mailbox, "steer", {
    ...request(3),
    kind: "steer",
    requestId: uuid(1),
    text: "steer",
  });
  same("more records");
  await ws.store.markProcessed(mailbox, "child", uuid(1));
  assert.equal(same("a processed mark").facts.unacknowledged?.id, uuid(2), "marks are read fresh");
  await ws.store.append(mailbox, "result", result(4, uuid(1)));
  state = agentState({ activeRequestId: uuid(2), completedRequestId: uuid(1) });
  same("a result for the first request");
  ws.store.delete(mailbox, "request", uuid(2));
  const afterRemoval = same("a removed request");
  assert.equal(
    afterRemoval.facts.task,
    "task 1",
    "the removed record dropped out of the cached view",
  );
  ws.store.delete(mailbox, "result", uuid(4));
  same("a removed result");
});

test("the record cache starts over when the mailbox is removed and recreated under a new run", async () => {
  const mailbox = ws.store.locate("scope-session", "worker");
  const cache = new MailboxRecordCache();
  let state = agentState({ activeRequestId: uuid(1) });
  ws.store.writeState(mailbox, state);
  await ws.store.append(mailbox, "request", request(1, "first incarnation"));
  await ws.store.append(mailbox, "request", request(2));
  readMailboxView(ws.store, ws.settings, mailbox, state, cache);
  assert.equal(ws.store.remove(mailbox), true);
  // The sequence counter restarts at 1: the new request has the old record's name (kind, number, id).
  const newRun = "22222222-2222-4222-8222-222222222222";
  state = agentState({ runId: newRun, activeRequestId: uuid(1) });
  ws.store.writeState(mailbox, state);
  await ws.store.append(mailbox, "request", { ...request(1, "second incarnation"), runId: newRun });
  const cached = readMailboxView(ws.store, ws.settings, mailbox, state, cache);
  const fresh = readMailboxView(ws.store, ws.settings, mailbox, state);
  assert.deepEqual(cached, fresh);
  assert.equal(cached.facts.task, "second incarnation");
});

test("a reload with one new record lists each kind directory once", async (t) => {
  const mailbox = ws.store.locate("scope-session", "worker");
  const cache = new MailboxRecordCache();
  const state = agentState({ activeRequestId: uuid(1) });
  ws.store.writeState(mailbox, state);
  for (let n = 1; n <= 5; n++) await ws.store.append(mailbox, "request", request(n));
  readMailboxView(ws.store, ws.settings, mailbox, state, cache);
  await ws.store.append(mailbox, "steer", { ...request(6), kind: "steer", requestId: uuid(1) });
  const original = fs.readdirSync as (...args: unknown[]) => unknown;
  const listed: string[] = [];
  t.mock.method(fs, "readdirSync", (...args: unknown[]) => {
    listed.push(basename(String(args[0])));
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    readMailboxView(ws.store, ws.settings, mailbox, state, cache);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  for (const directory of ["to-child", "to-owner"])
    assert.equal(
      listed.filter((d) => d === directory).length,
      1,
      `${directory} is listed once, not again to read the new record`,
    );
});

test("a reload of an unchanged mailbox parses no record, and a new record parses only itself", async (t) => {
  const mailbox = ws.store.locate("scope-session", "worker");
  const cache = new MailboxRecordCache();
  const state = agentState({ activeRequestId: uuid(1) });
  ws.store.writeState(mailbox, state);
  for (let n = 1; n <= 30; n++) await ws.store.append(mailbox, "request", request(n));
  const reads = recordReads(t);
  try {
    readMailboxView(ws.store, ws.settings, mailbox, state, cache);
    assert.equal(reads.count(), 30, "the first read parses every record");
    reads.reset();
    readMailboxView(ws.store, ws.settings, mailbox, state, cache);
    assert.equal(reads.count(), 0, "an unchanged mailbox parses nothing");
    await ws.store.append(mailbox, "request", request(31));
    reads.reset();
    readMailboxView(ws.store, ws.settings, mailbox, state, cache);
    assert.equal(reads.count(), 1, "only the new record is parsed");
    reads.reset();
    readMailboxView(ws.store, ws.settings, mailbox, state);
    assert.equal(reads.count(), 31, "negative control: without the cache every record is parsed");
  } finally {
    reads.stop();
  }
});

// -- the last record accepted in sequence order (#466) ------------------------------------------

test("#466: the last sequenced record and those before it stay acknowledged after a refusal", async () => {
  const { mailbox } = await unmarkedInterrupt();
  await ws.store.append(mailbox, "steer", directive(3, "steer"));
  const state = agentState({ activeRequestId: uuid(1), lastAck: ack(4, false) });
  const unacknowledged = (lastSequencedId?: string) =>
    readMailboxView(ws.store, ws.settings, mailbox, {
      ...state,
      ...(lastSequencedId !== undefined ? { lastSequencedId } : {}),
    }).facts.unacknowledged?.id;
  assert.equal(unacknowledged(uuid(3)), undefined);
  assert.equal(unacknowledged(uuid(2)), uuid(3), "a later record is still unacknowledged");
  assert.equal(unacknowledged(), uuid(2), "a state file without the field reads as before");
});

test("#466: an accepted record after the last sequenced one still counts", async () => {
  // An older child keeps the field it does not know while it moves lastAck on.
  const { mailbox } = await unmarkedInterrupt();
  await ws.store.append(mailbox, "steer", directive(3, "steer"));
  const state = agentState({ activeRequestId: uuid(1), lastAck: ack(3), lastSequencedId: uuid(2) });
  assert.equal(
    readMailboxView(ws.store, ws.settings, mailbox, state).facts.unacknowledged,
    undefined,
  );
});

test("#466: the field survives the state file", () => {
  const mailbox = ws.store.locate("scope-session", "worker");
  ws.store.writeState(mailbox, agentState({ lastSequencedId: uuid(2) }));
  assert.equal(ws.store.readState(mailbox)?.lastSequencedId, uuid(2));
});
