// Fault injection for the file mailbox: damaged record files, a lost sequence counter, a stale
// delivery cursor, clock skew against retention, and at-least-once redelivery.
//
// The mailbox is one file per record (`<seq>-<prefix>-<id>.json`, written by tmp + rename), not an
// append-only line file, so "a record cut mid-line" is a record file cut mid-JSON and "a saved
// offset" is the owner watcher's per-mailbox sequence cursor.
//
// Negative control for each test is named in its last comment line.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { KINDS } from "../../src/kinds/registry.ts";
import { FileMailboxStore, MailboxError } from "../../src/store/mailbox.ts";
import { OwnerWatcher } from "../../src/services/owner-watcher.ts";
import { pollWatchers, writeResult, addAgent } from "../support/messaging-world.ts";
import { settleUntil } from "../support/status-world.ts";
import { serviceWorld, type ServiceWorld } from "../support/service-harness.ts";
import {
  agentState,
  request,
  settingsWith,
  storeWorkspace,
  uuid,
} from "../support/store-fixtures.ts";
import { resultFile } from "./support/store-files.ts";

type After = { after(fn: () => unknown): void };

function world(t: After): ServiceWorld {
  const w = serviceWorld();
  t.after(w.cleanup);
  return w;
}

function watcher(w: ServiceWorld): OwnerWatcher {
  return new OwnerWatcher({
    ...w.deps,
    journal: w.journal,
    store: w.store,
    notifier: w.notifier,
    kinds: KINDS,
  });
}

const texts = (w: ServiceWorld) =>
  w.notifier.delivered.filter((n) => n.kind === "result").map((n) => n.content);

// -- damaged record files ----------------------------------------------------------------------

test("torn record: a zero-length record file fails list naming the file and the action", async () => {
  // Source: herdsman torn-write recovery; a power loss after rename can leave a zero-length file.
  const ws = storeWorkspace();
  try {
    const box = ws.store.locate("scope-session", "worker");
    await ws.store.append(box, "request", request(1));
    await ws.store.append(box, "request", request(2));
    const file = join(box, "to-child", `000000000002-request-${uuid(2)}.json`);
    writeFileSync(file, "");
    assert.throws(
      () => ws.store.list(box, ["request"]),
      (error: unknown) =>
        error instanceof MailboxError &&
        error.code === "FILE_CORRUPT" &&
        error.message.includes("000000000002-request") &&
        /remove the mailbox with stop_agent/.test(error.message),
    );
    // The neighbour is still readable on its own, and a window past the bad file lists cleanly.
    assert.equal(ws.store.read(box, "request", uuid(1))?.record.id, uuid(1));
    assert.deepEqual(ws.store.list(box, ["request"], { afterSeq: 2 }), []);
    // Negative control: a complete file in the same place lists without error.
    writeFileSync(file, JSON.stringify(request(2)));
    assert.equal(ws.store.list(box, ["request"]).length, 2);
  } finally {
    ws.cleanup();
  }
});

test("torn record: valid JSON of the wrong shape in the middle is FILE_CORRUPT naming the field; records around it stay readable", async () => {
  // Source: mailbox schema check (FM-07 family).
  const ws = storeWorkspace();
  try {
    const box = ws.store.locate("scope-session", "worker");
    for (const n of [1, 2, 3]) await ws.store.append(box, "request", request(n));
    const middle = join(box, "to-child", `000000000002-request-${uuid(2)}.json`);
    writeFileSync(middle, JSON.stringify({ ...request(2), text: 42 }));
    assert.throws(
      () => ws.store.list(box, ["request"]),
      (error: unknown) =>
        error instanceof MailboxError &&
        error.code === "FILE_CORRUPT" &&
        error.message.includes("/text") &&
        /stop_agent/.test(error.message),
    );
    assert.equal(ws.store.read(box, "request", uuid(1))?.record.id, uuid(1));
    assert.equal(ws.store.read(box, "request", uuid(3))?.record.id, uuid(3));
    assert.deepEqual(
      ws.store.list(box, ["request"], { afterSeq: 2 }).map((s) => s.record.id),
      [uuid(3)],
    );
    // Negative control: restoring the right shape makes the full list succeed in order.
    writeFileSync(middle, JSON.stringify(request(2)));
    assert.deepEqual(
      ws.store.list(box, ["request"]).map((s) => s.seq),
      [1, 2, 3],
    );
  } finally {
    ws.cleanup();
  }
});

test("torn record: a record cut mid-JSON is quarantined and reported once, and the valid records around it are delivered once", async (t) => {
  // Source: FM-07 (unreadable record), FM-03 (no duplicate delivery).
  const w = world(t);
  const agent = await addAgent(w, "worker");
  const first = await writeResult(w, agent, { text: "first" });
  const second = await writeResult(w, agent, { text: "second", requestId: w.ids.uuid() });
  const third = await writeResult(w, agent, { text: "third", requestId: w.ids.uuid() });
  const file = resultFile(agent.mailbox, second.record.id);
  const name = file.split("/").at(-1)!;
  const whole = readFileSync(file, "utf8");
  writeFileSync(file, whole.slice(0, Math.floor(whole.length / 2)));

  const watch = watcher(w);
  await watch.start();
  t.after(() => watch.stop());
  const delivered = texts(w);
  assert.equal(delivered.length, 2, "the torn record does not block the batch");
  assert.ok(delivered[0]!.includes("first") && delivered[1]!.includes("third"));
  assert.equal(existsSync(file), false, "moved out of to-owner");
  assert.equal(existsSync(join(agent.mailbox, "rejected", name)), true, "into rejected/");
  assert.equal(w.notifier.alerts.length, 1);
  assert.ok(w.notifier.alerts[0]!.text.includes(name), "names the file");
  assert.match(w.notifier.alerts[0]!.text, /resume or stop the agent/, "and the action");
  await settleUntil(() => w.store.isProcessed(agent.mailbox, "owner", third.record.id));
  // Two polls with their asynchronous drains run to completion (no real wait).
  await w.clock.advanceAsync(w.settings.mailbox.watchFallbackPollMs);
  await w.clock.advanceAsync(w.settings.mailbox.watchFallbackPollMs);
  assert.equal(w.notifier.alerts.length, 1, "the same fault is not re-reported on every poll");
  assert.equal(texts(w).length, 2, "no redelivery");
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", first.record.id), true);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", second.record.id), false);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", third.record.id), true);
});

test("torn write: a partial temp file from a writer that died before rename is invisible; the retry of the same id lands once", async () => {
  // Source: writeFileAtomically tmp + rename; FM-01 retry after crash.
  const ws = storeWorkspace();
  try {
    const box = ws.store.locate("scope-session", "worker");
    await ws.store.append(box, "request", request(1));
    const dir = join(box, "to-child");
    writeFileSync(
      join(dir, `.000000000002-request-${uuid(2)}.json.deadbeef.tmp`),
      '{"version":1,"id"',
    );
    assert.deepEqual(
      ws.store.list(box, ["request"]).map((s) => s.record.id),
      [uuid(1)],
    );
    const stored = await ws.store.append(box, "request", request(2));
    const again = await ws.store.append(box, "request", request(2));
    assert.equal(again.seq, stored.seq, "the retry returns the same sequence number");
    assert.equal(
      readdirSync(dir).filter((n) => n.includes(`-request-${uuid(2)}`) && n.endsWith(".json"))
        .length,
      1,
    );
    // Negative control: a different id is a new record with a new sequence number.
    assert.equal((await ws.store.append(box, "request", request(3))).seq, stored.seq + 1);
  } finally {
    ws.cleanup();
  }
});

// -- sequence counter and cursor ------------------------------------------------------------

test("crash between counter write and record write: the number is skipped, never reused, and delivery order holds", async () => {
  // Source: mailbox.ts comment on #withSequenceLock ("a crash skips a number, never reuses one").
  const ws = storeWorkspace();
  try {
    const box = ws.store.locate("scope-session", "worker");
    await ws.store.append(box, "request", request(1));
    // The crashed append had already bumped the counter to 2 but never wrote its record.
    writeFileSync(join(box, "to-child", ".seq"), "2");
    const next = await ws.store.append(box, "request", request(3));
    assert.equal(next.seq, 3, "seq 2 stays unused");
    assert.deepEqual(
      ws.store.list(box, ["request"]).map((s) => s.seq),
      [1, 3],
    );
    // Negative control: with a counter that lags behind the files, the directory scan still wins.
    writeFileSync(join(box, "to-child", ".seq"), "0");
    assert.equal((await ws.store.append(box, "request", request(4))).seq, 4);
  } finally {
    ws.cleanup();
  }
});

test("a garbage or empty .seq counter falls back to the directory scan instead of wedging append", async () => {
  // Source: #readCounter treats anything but a non-negative safe integer as 0.
  const ws = storeWorkspace();
  try {
    const box = ws.store.locate("scope-session", "worker");
    await ws.store.append(box, "request", request(1));
    for (const junk of ["", "not a number", "-5", "1e999"]) {
      writeFileSync(join(box, "to-child", ".seq"), junk);
      const n = ws.store.list(box, ["request"]).length + 1;
      const stored = await ws.store.append(box, "request", request(10 + n));
      assert.equal(stored.seq, n, `counter ${JSON.stringify(junk)} is ignored, scan wins`);
    }
    // Negative control: sequence numbers stayed unique and ascending.
    const seqs = ws.store.list(box, ["request"]).map((s) => s.seq);
    assert.deepEqual(
      seqs,
      [...seqs].sort((a, b) => a - b),
    );
    assert.equal(new Set(seqs).size, seqs.length);
  } finally {
    ws.cleanup();
  }
});

// The owner watcher drops its per-mailbox cursor when the mailbox's run (state.runId) changes, so a
// remove and recreate of the same label between two watcher passes does not skip the new run's
// low-numbered records. The next test is the control where a pass happens in between.
test("a mailbox removed and recreated between watcher passes still delivers its new records", async (t) => {
  // Source: owner-watcher.ts `cursor`; sequence numbers restart at 1 in a new mailbox. Models the
  // saved-offset-longer-than-the-file case (the file shrank under the reader).
  const w = world(t);
  const agent = await addAgent(w, "worker");
  await writeResult(w, agent, { text: "old one" });
  await writeResult(w, agent, { text: "old two", requestId: w.ids.uuid() });
  await writeResult(w, agent, { text: "old three", requestId: w.ids.uuid() });
  const watch = watcher(w);
  await watch.start();
  t.after(() => watch.stop());
  assert.equal(texts(w).length, 3);

  // stop_agent and a new delegate_agent with the same label, with no watcher pass in between.
  w.store.remove(agent.mailbox);
  const fresh = await addAgent(w, "worker", { state: { runId: uuid(900) } });
  await writeResult(w, fresh, { text: "new run result" });
  pollWatchers(w);
  assert.ok(
    texts(w).some((c) => c.includes("new run result")),
    "the new run's seq-1 result must not be skipped by the old run's cursor",
  );
});

test("negative control for the cursor reset: with a watcher pass between remove and recreate the new run is delivered", async (t) => {
  const w = world(t);
  const agent = await addAgent(w, "worker");
  await writeResult(w, agent, { text: "old one" });
  await writeResult(w, agent, { text: "old two", requestId: w.ids.uuid() });
  const watch = watcher(w);
  await watch.start();
  t.after(() => watch.stop());
  w.store.remove(agent.mailbox);
  pollWatchers(w);
  const fresh = await addAgent(w, "worker", { state: { runId: uuid(900) } });
  await writeResult(w, fresh, { text: "new run result" });
  pollWatchers(w);
  assert.ok(texts(w).some((c) => c.includes("new run result")));
});

// -- at-least-once delivery -----------------------------------------------------------------

test("FM-01: a crash between inject and mark-processed redelivers once on restart, then never again", async (t) => {
  // Source: FM-01; the documented at-least-once window.
  const w = world(t);
  const agent = await addAgent(w, "worker");
  const stored = await writeResult(w, agent, { text: "needs a mark" });

  const real = w.store.markProcessed.bind(w.store);
  w.store.markProcessed = () => {
    throw new Error("process died before the mark was saved");
  };
  const crashing = watcher(w);
  await crashing.start();
  await crashing.stop(); // the process is gone: its in-memory retry state dies with it
  assert.equal(texts(w).length, 1);
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), false);

  w.store.markProcessed = real;
  const restarted = watcher(w);
  await restarted.start();
  t.after(() => restarted.stop());
  assert.equal(texts(w).length, 2, "at-least-once: the unmarked record is delivered again");
  assert.equal(w.store.isProcessed(agent.mailbox, "owner", stored.record.id), true);
  const third = watcher(w);
  await third.start();
  t.after(() => third.stop());
  pollWatchers(w);
  assert.equal(texts(w).length, 2, "once marked, no further redelivery");
  // Negative control: an unmarked record is the only reason for the second delivery (see count 1 -> 2).
});

test("a duplicate id written by hand into a second file is delivered once, from the lowest sequence", async (t) => {
  // Source: FM-03; planDelivery keeps the lowest seq for a repeated id.
  const w = world(t);
  const agent = await addAgent(w, "worker");
  const original = await writeResult(w, agent, { text: "original content" });
  const dir = join(agent.mailbox, "to-owner");
  const copy = { ...original.record, text: "different content, same id" };
  writeFileSync(join(dir, `000000000009-result-${original.record.id}.json`), JSON.stringify(copy));
  const watch = watcher(w);
  await watch.start();
  t.after(() => watch.stop());
  assert.equal(texts(w).length, 1);
  assert.ok(texts(w)[0]!.includes("original content"));
  assert.ok(!texts(w)[0]!.includes("different content"));
  pollWatchers(w);
  assert.equal(texts(w).length, 1);
  // Negative control: a different id with the same text would be delivered separately (duplicates.test.ts).
});

// A retry of a known id returns the stored record, not the caller's.
test("re-appending a known id with different content returns the stored record", async () => {
  // Source: mailbox.ts append: the retry path returns the stored record.
  const ws = storeWorkspace();
  try {
    const box = ws.store.locate("scope-session", "worker");
    await ws.store.append(box, "request", request(1, "first text"));
    const second = await ws.store.append(box, "request", request(1, "second text"));
    const stored = ws.store.read(box, "request", uuid(1))!.record;
    assert.equal(stored.text, "first text", "the file keeps the first content");
    assert.equal(
      second.record.text,
      "first text",
      "the returned record must be what is stored, not the rejected retry",
    );
  } finally {
    ws.cleanup();
  }
});

// -- clock skew against retention ------------------------------------------------------------

test("clock skew: a settled mailbox stamped in the future survives collect until the clock passes it, then goes", () => {
  // Source: collect() compares state.updatedAt with olderThan; no permanent wedge.
  const ws = storeWorkspace(settingsWith({ mailbox: { retentionMs: 3_600_000 } }));
  try {
    const box = ws.store.locate("scope-session", "worker");
    ws.store.writeState(
      box,
      agentState({ lifecycle: "settled", updatedAt: ws.clock.now() + 86_400_000 }),
    );
    assert.deepEqual(ws.store.collect(ws.store.retentionCutoff()).removed, []);
    ws.clock.advance(86_400_000 + 3_600_000 + 1);
    assert.deepEqual(ws.store.collect(ws.store.retentionCutoff()).removed, [box]);
    // Negative control: the same state stamped in the past is collected at once.
    const old = ws.store.locate("scope-session", "old");
    ws.store.writeState(old, agentState({ label: "old", lifecycle: "settled", updatedAt: 1 }));
    assert.deepEqual(ws.store.collect(ws.store.retentionCutoff()).removed, [old]);
  } finally {
    ws.cleanup();
  }
});

test("clock skew: a running or claimed mailbox is never collected, whatever the clock says", () => {
  // Source: collect() lifecycle gate and live-claim check.
  const ws = storeWorkspace(settingsWith({ mailbox: { retentionMs: 3_600_000 } }));
  try {
    const running = ws.store.locate("scope-session", "running");
    ws.store.writeState(
      running,
      agentState({ label: "running", lifecycle: "running", updatedAt: 1 }),
    );
    const claimed = ws.store.locate("scope-session", "claimed");
    ws.store.writeState(
      claimed,
      agentState({ label: "claimed", lifecycle: "settled", updatedAt: 1 }),
    );
    const release = ws.store.claim(claimed);
    ws.clock.advance(10 * 365 * 86_400_000);
    assert.deepEqual(ws.store.collect(ws.store.retentionCutoff()).removed, []);
    // A clock that jumps backwards moves the cutoff back: still nothing live is removed.
    ws.clock.advance(0);
    assert.deepEqual(ws.store.collect(1).removed, []);
    // Negative control: once the claim is released the settled mailbox is collectable.
    release();
    assert.deepEqual(ws.store.collect(ws.store.retentionCutoff()).removed, [claimed]);
  } finally {
    ws.cleanup();
  }
});

// -- store reopened ---------------------------------------------------------------------------

test("a store reopened after a crash reads the same records and processed set (no in-memory state)", async () => {
  // Source: processed-set persistence across restart (FM-01).
  const ws = storeWorkspace();
  try {
    const box = ws.store.locate("scope-session", "worker");
    await ws.store.append(box, "request", request(1));
    await ws.store.append(box, "request", request(2));
    await ws.store.markProcessed(box, "child", uuid(1));
    const reopened = new FileMailboxStore({
      mailboxRoot: ws.mailboxRoot,
      peersRoot: ws.peersRoot,
      locksDir: ws.locksDir,
      kinds: KINDS,
      settings: () => ws.settings,
      clock: ws.clock,
    });
    const pending = reopened
      .list(box, ["request"])
      .filter((s) => !reopened.isProcessed(box, "child", s.record.id))
      .map((s) => s.record.id);
    assert.deepEqual(pending, [uuid(2)]);
    // Negative control: without the processed file the first record is pending again.
    rmSync(join(box, "processed-child.json"));
    assert.equal(reopened.isProcessed(box, "child", uuid(1)), false);
  } finally {
    ws.cleanup();
  }
});
