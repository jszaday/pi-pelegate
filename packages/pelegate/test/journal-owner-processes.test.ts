// The owner side's discovery against real writer processes (#271, #315; ported from the shadow's
// tests by #320), over `ownerSide` in support/journal-owner-world.ts. Each test spawns child
// processes, so they sit in a file of their own, apart from the in-process tests of
// journal-owner-side.test.ts and their per-file timeout.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { basename } from "node:path";
import test from "node:test";
import { HOST } from "./support/journal-series-fixtures.ts";
import { judged, ownerSide } from "./support/journal-owner-world.ts";

// Dropped notices from real writer processes (#271, ported from the shadow's tests by #320). A child
// of this build writes the state of new mailboxes in the owner's scope and loses some notices: a
// queue overflow or a failing journal, then close() at once. Its presence record, kept with
// `closedAt` as evidence, must turn those changes into a reconcile reason, so the user is not told
// to update pelegate. A child killed with notices still queued records nothing: those changes are
// unannounced unless the child was of this host, where its series lock proves it dead (#291); of
// another host it cannot be proven dead (the known residual, #315). Mutations killed: the follower
// ignoring a record that carries `closedAt` (overflow), and raising no reason for a writer that
// newly reports `failing` (failing).
/** More owner time than a drop or agreement run spends: about ten reconcile intervals at most. */
const OWNER_HEAD_START_MS = 1_200_000;
const DROP_CHILD = new URL("./support/journal-drop-child.fixture.ts", import.meta.url).pathname;

async function dropRun(
  t: test.TestContext,
  mode: "overflow-close" | "failing-close" | "kill",
  hostId = HOST,
) {
  // The owner's clock starts behind the real time by more than the owner time it runs before the
  // burst, then catches up with it: the child's registry times stay fresh on the owner's clock, so
  // its series is never skipped as quiet and its closed record is read.
  const s = await ownerSide(t, {}, { startTime: Date.now() - OWNER_HEAD_START_MS });
  const proc = spawn(
    process.execPath,
    [DROP_CHILD, s.w.dir, s.w.identity.scopeId, s.w.identity.sessionId, hostId, mode],
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  t.after(() => proc.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  proc.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const exited = new Promise<NodeJS.Signals | null>((resolve) =>
    proc.on("exit", (_code, signal) => resolve(signal)),
  );
  const deadline = Date.now() + 30_000;
  while (!stdout.includes("ready\n")) {
    assert.ok(Date.now() < deadline, `child never ready: ${stdout} ${stderr}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  // The owner sees the child's new series and its first mailbox, and the scan that reason starts,
  // before the burst: what follows is judged by counted scans only.
  for (let i = 0; i < 2; i++) await s.tick(s.settings.journal.reconcileMs);
  await s.tick(judged(s.settings));
  assert.ok(s.w.clock.now() < Date.now(), "the owner is still behind the real time");
  const before = s.side.journalAlerts!.stats();
  assert.deepEqual(
    { unannounced: before.unannounced, unattributed: before.unattributed },
    { unannounced: 0, unattributed: 0 },
    "the child's announced first write is explained",
  );
  proc.stdin.end("go\n");
  const signal = await exited;
  const line = stdout.trim().split("\n").pop() ?? "";
  assert.ok(line.startsWith("{"), `child output: ${stdout} ${stderr}`);
  const child = JSON.parse(line) as {
    mailboxes: string[];
    stats: { written: number; dropped: number };
  };
  // The owner catches up with the real time the child took, then runs past a reconcile scan and
  // the wait before a change no notice explained is judged.
  await s.tick(Math.max(0, Date.now() - s.w.clock.now()));
  for (let i = 0; i < 3; i++) await s.tick(s.settings.journal.reconcileMs);
  await s.tick(judged(s.settings));
  const stats = s.side.journalAlerts!.stats();
  const alerts = s.w.notifier.alerts.filter((a) => /does not announce/.test(a.text));
  return { child, signal, stats, alerts };
}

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

test("owner side: a child of another host killed with notices still queued: those changes are unannounced (the residual, #315)", async (t) => {
  const r = await dropRun(t, "kill", "host-b");
  assert.equal(r.signal, "SIGKILL");
  assert.equal(r.child.stats.written, 1, "the burst was still queued at the kill");
  const lost = r.child.mailboxes.length - 1;
  assert.equal(r.stats.unannounced, lost, JSON.stringify(r.stats));
  assert.equal(r.alerts.length, 1, "one alert for the episode");
});

// Agreement with several real writer processes at once (#274, ported from the shadow's tests by
// #320): writers of this build on one data root, on overlapping and disjoint mailboxes and on two
// host identifiers, with appends and marks contending for a mailbox's locks across processes. Every
// change reaches the owner as a notice of its mailbox, of a kind that explains it, at the follower
// poll after the write (not by a reconcile scan), and the reconcile scans that follow find nothing
// unannounced. The control is an older build's write at the end: the same scans do count it.
const AGREEMENT_CHILD = new URL("./support/journal-agreement-child.fixture.ts", import.meta.url)
  .pathname;

interface AgreementOp {
  op: "state" | "append" | "processed";
  label: string;
  n: number;
}
const op =
  (kind: AgreementOp["op"]) =>
  (label: string, n: number): AgreementOp => ({ op: kind, label, n });
const opState = op("state");
const opAppend = op("append");
const opProcessed = op("processed");
/** The notice kind that announces each op. */
const NOTICE_OF: Record<AgreementOp["op"], string> = {
  state: "state",
  append: "record",
  processed: "processed",
};

function agreementWriter(
  t: test.TestContext,
  s: Awaited<ReturnType<typeof ownerSide>>,
  hostId: string,
) {
  const job = {
    dataRoot: s.w.dir,
    scopeId: s.w.identity.scopeId,
    ownerSessionId: s.w.identity.sessionId,
  };
  const child = spawn(process.execPath, [AGREEMENT_CHILD, JSON.stringify(job)], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PELEGATE_HOST_ID: hostId },
  });
  t.after(() => child.kill("SIGKILL"));
  let buffered = "";
  let stderr = "";
  const waiting: ((line: string) => void)[] = [];
  const failed: ((error: Error) => void)[] = [];
  child.stderr.on("data", (d: Buffer) => (stderr += String(d)));
  child.stdout.on("data", (d: Buffer) => {
    buffered += String(d);
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      failed.shift();
      waiting.shift()?.(line);
    }
  });
  child.once("exit", (code) => {
    for (const fail of failed.splice(0))
      fail(new Error(`writer exited (${code}) before replying: ${stderr}`));
  });
  return {
    write(ops: AgreementOp[]) {
      return new Promise<{ stats: { written: number; dropped: number } }>((resolve, reject) => {
        waiting.push((line) => resolve(JSON.parse(line) as never));
        failed.push(reject);
        child.stdin.write(`${JSON.stringify({ cmd: "write", flush: true, ops })}\n`);
      });
    },
  };
}

async function agreementRun(
  t: test.TestContext,
  hosts: string[],
  rounds: number,
  opsOf: (round: number, i: number) => AgreementOp[],
) {
  const s = await ownerSide(t, {}, { startTime: Date.now() - OWNER_HEAD_START_MS });
  const heard = new Map<string, string[]>();
  const off = s.journal.follower.subscribe((batch) => {
    for (const c of batch.changed)
      heard.set(c.mailbox, [...(heard.get(c.mailbox) ?? []), ...c.kinds]);
  });
  t.after(off);
  const writers = hosts.map((h) => agreementWriter(t, s, h));
  const scope = s.w.identity.scopeId;
  for (let round = 0; round < rounds; round++) {
    const ops = writers.map((_, i) => opsOf(round, i));
    const replies = await Promise.all(writers.map((w, i) => w.write(ops[i]!)));
    for (const r of replies) assert.equal(r.stats.dropped, 0, JSON.stringify(r));
    heard.clear();
    await s.tick(); // one follower poll
    for (const o of ops.flat()) {
      const mailbox = basename(s.w.store.locate(scope, o.label));
      const kinds = heard.get(mailbox) ?? [];
      assert.ok(
        kinds.some((k) => k.split(":")[0] === NOTICE_OF[o.op]),
        `round ${round}: ${o.op} on ${o.label} announced at the next poll: ${JSON.stringify(kinds)}`,
      );
    }
    await s.tick(s.settings.journal.reconcileMs); // at least one reconcile scan per round
  }
  await s.tick(judged(s.settings));
  assert.ok(s.w.clock.now() < Date.now(), "the owner is still behind the real time");
  const stats = s.side.journalAlerts!.stats();
  assert.deepEqual(
    { unannounced: stats.unannounced, unattributed: stats.unattributed },
    { unannounced: 0, unattributed: 0 },
    JSON.stringify(stats),
  );
  assert.deepEqual(s.w.notifier.alerts, []);
  // Control: the same scans count a write no notice announced.
  s.older.writeState(s.w.store.locate(scope, "older-build"), {
    ...s.agent.state,
    label: "older-build",
    lifecycle: "exited",
    updatedAt: s.w.clock.now(),
  });
  await s.tick(s.settings.journal.reconcileMs);
  await s.tick(judged(s.settings));
  assert.equal(s.side.journalAlerts!.stats().unannounced, 1, "control: an older build's write");
}

test("owner side: several writer processes at once on overlapping and disjoint mailboxes: every change is announced", async (t) => {
  // Each writer has a mailbox of its own and shares two with the others; appends and marks to a
  // shared mailbox contend for its sequence lock across processes.
  await agreementRun(t, ["host-a", "host-a", "host-a"], 4, (round, i) => [
    opState(`own-${i}`, round),
    opAppend(`own-${i}`, round * 10 + i + 1),
    opAppend("shared-1", round * 10 + i + 1),
    opProcessed("shared-1", round * 10 + i + 1),
    opState(`shared-${(round + i) % 2}`, round),
  ]);
});

test("owner side: two host identifiers writing into one root: every change is announced", async (t) => {
  const hosts = ["host-a", "host-b"];
  await agreementRun(t, hosts, 3, (round, i) => [
    opState(`${hosts[i]}-${i}`, round),
    opAppend("both-hosts", round * 10 + i + 1),
    opState(`both-${round % 2}`, round),
  ]);
});
