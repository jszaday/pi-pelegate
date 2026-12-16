// Four real processes append to one mailbox in a tight loop: nobody is overtaken without bound, and nobody waits unboundedly.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const WORKER = fileURLToPath(
  new URL("../../scripts/test-workers/seq-wait-worker.ts", import.meta.url),
);
const WORKERS = 4;
const PER_WORKER = 40;
// Arrival-order service lets at most the other writers go first (one each, plus a race at the edge).
// A process descheduled between reading its start time and queueing can be ordered behind one that started a little later; only a later start by more than this counts as overtaking.
const START_SLACK_MS = 10;
const MAX_OVERTAKES = 2 * WORKERS;
// In arrival order a writer waits for the writers ahead of it, one hold each. The hold is measured
// from the run (its span over its appends), so a slow runner scales the bound instead of failing it.
const MAX_WAIT_HOLDS = 10 * WORKERS;
const MIN_MAX_WAIT_MS = 500;

type Op = { start: number; end: number; seq: number };

function run(args: string[]): Promise<Op[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`worker exited ${code}: ${err}`)),
    );
  });
}

/** How many appends that started later than `op` were still given a lower sequence number. */
export function overtakes(all: Op[], op: Op): number {
  return all.filter((other) => other.start > op.start + START_SLACK_MS && other.seq < op.seq)
    .length;
}

test("the overtake count sees a later start served first (negative control)", () => {
  const first = { start: 1, end: 9, seq: 3 };
  const later = { start: 1 + START_SLACK_MS + 1, end: 3, seq: 1 };
  assert.equal(overtakes([first, later], first), 1);
  assert.equal(overtakes([first, later], later), 0);
});

test("writers contending for one sequence lock are served in arrival order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-fair-"));
  try {
    const gate = join(dir, "gate");
    const roots = [join(dir, "mailboxes"), join(dir, "peers"), join(dir, "locks")];
    const runs = Array.from({ length: WORKERS }, (_, i) =>
      run([...roots, "worker", String(i + 1), String(PER_WORKER), gate]),
    );
    await new Promise((resolve) => setTimeout(resolve, 600)); // let every worker load before the gate opens
    writeFileSync(gate, "");
    const all = (await Promise.all(runs)).flat();
    assert.equal(all.length, WORKERS * PER_WORKER);
    const worstOvertakes = Math.max(...all.map((op) => overtakes(all, op)));
    const worstWait = Math.max(...all.map((op) => op.end - op.start));
    const hold =
      (Math.max(...all.map((op) => op.end)) - Math.min(...all.map((op) => op.start))) / all.length;
    const maxWait = Math.max(MIN_MAX_WAIT_MS, MAX_WAIT_HOLDS * hold);
    assert.ok(
      worstOvertakes <= MAX_OVERTAKES,
      `an append was overtaken by ${worstOvertakes} later arrivals (limit ${MAX_OVERTAKES}); the sequence lock is not served in arrival order`,
    );
    assert.ok(
      worstWait <= maxWait,
      `the slowest append took ${worstWait.toFixed(0)} ms (limit ${maxWait.toFixed(0)} ms, ${MAX_WAIT_HOLDS} holds of ${hold.toFixed(1)} ms); a waiter starved behind the lock`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
