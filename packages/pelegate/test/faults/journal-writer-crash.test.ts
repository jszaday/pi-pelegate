// Crash tests for the writer side of the change journal (design section 8, #254), with real child
// processes killed at a known point: a torn notice and a record with no notice. After every kill the
// notices written before it are all readable, and a fresh process opens a new series and carries on.
// Each step of a rotation is in journal-writer-rotation-crash.test.ts, split for the time limit.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { KINDS } from "../../src/kinds/registry.ts";
import { journalSeriesLockPath } from "../../src/store/journal-notifier.ts";
import { claimProcessLock } from "../../src/store/lock.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { readJournal } from "../support/journal-notices.ts";
import { FakeClock } from "../support/fake-clock.ts";
import { settingsWith } from "../support/store-fixtures.ts";
import { HOST, appendedOf, dataRoot, killed, recover, run } from "./support/journal-crash.ts";

test("a notice torn by a crash costs only itself: earlier notices read, the series never grows again, a restart opens a new series", async () => {
  const root = dataRoot();
  const { child, line } = run({ mode: "torn", dataRoot: root, after: 10 });
  const reached = await line;
  assert.match(reached, /^reached torn/);
  assert.equal(appendedOf(reached), 10);
  await killed(child);
  const [crashed] = readJournal(root);
  assert.equal(crashed!.notices.length, 10, "every complete notice is readable");
  assert.ok(crashed!.notices.every((n) => n.kind === "record"));
  assert.equal(crashed!.tornBytes, 7, "the torn prefix is the tail");
  await recover(root, 2);
  const series = readJournal(root);
  const old = series.find((s) => s.series === crashed!.series)!;
  assert.equal(old.notices.length, 10, "the crashed series is unchanged by the restart");
  assert.equal(old.tornBytes, 7);
  assert.equal(series.find((s) => s.series !== crashed!.series)!.notices.length, 5);
});

test("a crash after the durable write and before the notice leaves the record, unannounced and intact", async () => {
  const root = dataRoot();
  const { child, line } = run({ mode: "unannounced", dataRoot: root });
  assert.match(await line, /^reached before-notice/);
  await killed(child);
  const store = new FileMailboxStore({
    mailboxRoot: join(root, "mailboxes"),
    peersRoot: join(root, "peers"),
    locksDir: join(root, "locks"),
    kinds: KINDS,
    settings: () => settingsWith(),
    clock: new FakeClock(1700000000000),
  });
  const mailbox = store.locate("scope-session", "worker");
  assert.equal(store.list(mailbox, ["request"]).length, 1, "the record is durable");
  assert.deepEqual(
    readJournal(root).flatMap((s) => s.notices),
    [],
    "and no notice names it, which the reconcile scan finds",
  );
});

test("a crashed writer's series lock is retired by the next claimant on this host (the sweep's premise)", async () => {
  const root = dataRoot();
  const { child, line } = run({ mode: "torn", dataRoot: root, after: 3 });
  await line;
  await killed(child);
  const [crashed] = readJournal(root);
  const lock = journalSeriesLockPath(join(root, "locks"), HOST, crashed!.series);
  assert.equal(existsSync(lock), true, "the lock outlived the process");
  claimProcessLock(lock, { name: "probe", owner: { runId: randomUUID(), hostId: HOST } })();
});
