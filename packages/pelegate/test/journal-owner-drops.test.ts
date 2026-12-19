// The owner side against writer children of this build that lose notices (#271, ported from the
// shadow's tests by #320), over `dropRun` in support/journal-owner-drops.ts. A child writes the state
// of new mailboxes in the owner's scope and loses some notices: a queue overflow or a failing
// journal, then close() at once. Its presence record, kept with `closedAt` as evidence, must turn
// those changes into a reconcile reason, so the user is not told to update pelegate. A child killed
// with notices still queued records nothing: those changes are unannounced unless the child was of
// this host, where its series lock proves it dead (#291); of another host it cannot be proven dead
// (the known residual, #315, in journal-owner-processes.test.ts). Mutations killed: the follower
// ignoring a record that carries `closedAt` (overflow), and raising no reason for a writer that
// newly reports `failing` (failing).
import assert from "node:assert/strict";
import test from "node:test";
import { dropRun } from "./support/journal-owner-drops.ts";

test("owner side: a child that overflows its queue and closes at once alerts nothing", async (t) => {
  const r = await dropRun(t, "overflow-close");
  assert.equal(r.signal, null);
  const { written, dropped } = r.child.stats;
  assert.ok(dropped > 0, `the child dropped notices: ${JSON.stringify(r.child.stats)}`);
  assert.equal(written + dropped, r.child.mailboxes.length, "every write was announced or dropped");
  assert.equal(r.stats.unannounced, 0, JSON.stringify(r.stats));
  assert.deepEqual(r.alerts, []);
});

test("owner side: a child whose journal fails and closes at once alerts nothing", async (t) => {
  const r = await dropRun(t, "failing-close");
  assert.equal(r.signal, null);
  const { written, dropped } = r.child.stats;
  assert.equal(written, 1, "only the first write reached the journal");
  assert.equal(dropped, r.child.mailboxes.length - 1, JSON.stringify(r.child.stats));
  assert.equal(r.stats.unannounced, 0, JSON.stringify(r.stats));
  assert.deepEqual(r.alerts, []);
});

test("owner side: a child of this host killed with notices still queued is proven dead by its lock", async (t) => {
  const r = await dropRun(t, "kill");
  assert.equal(r.signal, "SIGKILL");
  assert.equal(r.child.stats.written, 1, "the burst was still queued at the kill");
  const lost = r.child.mailboxes.length - 1;
  assert.deepEqual(
    { unannounced: r.stats.unannounced, unattributed: r.stats.unattributed },
    { unannounced: 0, unattributed: lost },
    "#291: the series lock proves the writer dead",
  );
  assert.deepEqual(r.alerts, []);
});
