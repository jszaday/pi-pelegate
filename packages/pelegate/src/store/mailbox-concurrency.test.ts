// Two real processes appending to one mailbox: sequence numbers stay unique, gap-free and ordered.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
// pelegate-real-time: a store that reads back what real writer processes wrote; nothing here waits on or compares its time
import { createNodeClock } from "../adapters/node-clock.ts";
import { KINDS } from "../kinds/registry.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { FileMailboxStore } from "./mailbox.ts";

const WORKER = fileURLToPath(
  new URL("../../scripts/test-workers/append-worker.ts", import.meta.url),
);
const PER_WORKER = 25;

function runWorker(args: string[]): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, ...args], { stdio: ["ignore", "pipe", "pipe"] });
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

/** Throws unless the sequences together are exactly 1..n once each and each is increasing. */
function assertUniqueMonotonic(perWorker: number[][]): void {
  const all = perWorker.flat().sort((a, b) => a - b);
  assert.deepEqual(
    all,
    all.map((_, i) => i + 1),
    `sequence numbers must be exactly 1..${all.length} with no duplicates: ${all.join(",")}`,
  );
  for (const seqs of perWorker)
    assert.deepEqual(
      seqs,
      [...seqs].sort((a, b) => a - b),
      "one process sees increasing numbers",
    );
}

test("the ordering check fails on duplicates and gaps (negative control)", () => {
  assert.throws(
    () =>
      assertUniqueMonotonic([
        [1, 2],
        [2, 3],
      ]),
    /no duplicates/,
  );
  assert.throws(() => assertUniqueMonotonic([[1, 3]]), /no duplicates/);
  assert.throws(() => assertUniqueMonotonic([[2, 1]]), /increasing|no duplicates/);
  assertUniqueMonotonic([
    [1, 3],
    [2, 4],
  ]);
});

test("concurrent appends from two processes stay unique, gap-free and ordered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-concurrent-"));
  try {
    const roots = [join(dir, "mailboxes"), join(dir, "peers"), join(dir, "locks")];
    const [a, b] = await Promise.all([
      runWorker([...roots, "worker", "aaaaaaaa", String(PER_WORKER)]),
      runWorker([...roots, "worker", "bbbbbbbb", String(PER_WORKER)]),
    ]);
    assertUniqueMonotonic([a, b]);
    const store = new FileMailboxStore({
      mailboxRoot: roots[0]!,
      peersRoot: roots[1]!,
      locksDir: roots[2]!,
      kinds: KINDS,
      settings: () => DEFAULTS,
      clock: createNodeClock(),
    });
    const listed = store.list(store.locate("scope-session", "worker"), ["request"]);
    assert.deepEqual(
      listed.map((s) => s.seq),
      Array.from({ length: PER_WORKER * 2 }, (_, i) => i + 1),
    );
    // Each record landed under the sequence number its writer was told.
    const bySeq = new Map(listed.map((s) => [s.record.id, s.seq]));
    for (const [tag, seqs] of [
      ["aaaaaaaa", a],
      ["bbbbbbbb", b],
    ] as const)
      seqs.forEach((seq, i) =>
        assert.equal(bySeq.get(`${tag}-0000-4000-8000-${String(i + 1).padStart(12, "0")}`), seq),
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
