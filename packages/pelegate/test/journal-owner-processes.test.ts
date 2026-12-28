// The owner side against real writer processes, part two (#271, #274, #315; ported from the
// shadow's tests by #320): a writer of another host killed with notices still queued, over
// `dropRun` in support/journal-owner-drops.ts, and several writers at once. The other dropped-notice
// tests are in journal-owner-drops.test.ts: each test spawns processes, so they are split over two
// files to keep each well inside its per-file timeout on a slow runner (#350).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { basename } from "node:path";
import test from "node:test";
import { judged, ownerSide } from "./support/journal-owner-world.ts";
import { dropRun, OWNER_HEAD_START_MS } from "./support/journal-owner-drops.ts";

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
  // pelegate-real-time: the owner's fake clock starts OWNER_HEAD_START_MS behind; a stall only widens the gap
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
