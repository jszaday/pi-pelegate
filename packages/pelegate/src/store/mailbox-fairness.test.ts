// Writers queued on one mailbox's sequence lock are served in arrival order, and a releaser that comes straight back queues behind them.
// Arrival order is made deterministic by watching the lock's queue directory, not by timing, so a slow runner cannot reorder it.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createNodeClock } from "../adapters/node-clock.ts";
import { KINDS } from "../kinds/registry.ts";
import { DEFAULTS } from "../settings/schema.ts";
import { claimProcessLock, lockQueuePath } from "./lock.ts";
import { FileMailboxStore, mailboxSequenceLockPath } from "./mailbox.ts";
import { request } from "../../test/support/store-fixtures.ts";

const WORKER = fileURLToPath(
  new URL("../../scripts/test-workers/seq-wait-worker.ts", import.meta.url),
);
const QUEUED_WRITERS = 3;
const RELEASER_APPENDS = 5;
// Only keeps a broken queue from hanging the run, and is shorter than the file timeout so its message
// is the one reported; it is not a measure of how long a wait may take.
const GIVE_UP_MS = 5_000;
const POLL_MS = 5;

type Op = { start: number; end: number; seq: number };

function runWorker(args: string[], children: ChildProcess[]): Promise<Op[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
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

/** Resolves once `queue` holds `count` tickets, or rejects after GIVE_UP_MS. */
async function waitForTickets(queue: string, count: number, failures: Error[]): Promise<void> {
  const deadline = Date.now() + GIVE_UP_MS;
  while (!existsSync(queue) || readdirSync(queue).length < count) {
    if (failures[0]) throw failures[0];
    if (Date.now() > deadline)
      throw new Error(
        `${count} writers never queued in ${queue}; a writer that finds the sequence lock busy must take a ticket there`,
      );
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** Throws unless the sequence numbers are exactly `expected`, in order. */
function assertServedInOrder(label: string, got: number[], expected: number[]): void {
  assert.deepEqual(
    got,
    expected,
    `${label}: sequence numbers ${got.join(",")} are not the arrival order ${expected.join(",")}`,
  );
}

test("the order check fails on a writer served out of turn (negative control)", () => {
  assert.throws(() => assertServedInOrder("x", [2, 1, 3], [1, 2, 3]), /not the arrival order/);
  assertServedInOrder("x", [1, 2, 3], [1, 2, 3]);
});

test("queued writers are served in arrival order, ahead of a releaser coming straight back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-fair-"));
  try {
    const roots = {
      mailboxRoot: join(dir, "mailboxes"),
      peersRoot: join(dir, "peers"),
      locksDir: join(dir, "locks"),
    };
    const store = new FileMailboxStore({
      ...roots,
      kinds: KINDS,
      settings: () => DEFAULTS,
      clock: createNodeClock(),
    });
    const mailbox = store.locate("scope-session", "worker");
    // The lock `append` takes for the request directory of this mailbox (see #withSequenceLock).
    const requestDir = join(
      mailbox,
      KINDS.find((def) => def.name === "request")!.storage.directory,
    );
    const lockPath = mailboxSequenceLockPath(roots.locksDir, requestDir);
    await store.append(mailbox, "request", {
      ...request(0),
      id: "00000000-0000-4000-8000-000000000000",
    });
    const holder = claimProcessLock(lockPath, { name: "test holder" });
    const writers: Promise<Op[]>[] = [];
    const children: ChildProcess[] = [];
    // A worker that fails early is recorded at once, so the wait for tickets reports it and no rejection goes unhandled.
    const failures: Error[] = [];
    try {
      // Start each writer only after the previous one is queued, so the arrival order is known.
      for (let i = 1; i <= QUEUED_WRITERS; i++) {
        const writer = runWorker(
          [
            roots.mailboxRoot,
            roots.peersRoot,
            roots.locksDir,
            "worker",
            String(i),
            "1",
            dir, // the gate: an existing path, so the worker starts at once
          ],
          children,
        );
        writer.catch((error: Error) => failures.push(error));
        writers.push(writer);
        await waitForTickets(lockQueuePath(lockPath), i, failures);
      }
    } catch (error) {
      // Stop the workers by PID so none outlives the test and writes into the removed directory.
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) child.kill();
      throw error;
    } finally {
      holder();
    }
    // The releaser comes straight back, as an append loop does, while the writers are queued.
    const releaser: number[] = [];
    for (let i = 0; i < RELEASER_APPENDS; i++)
      releaser.push(
        (
          await store.append(mailbox, "request", {
            ...request(100 + i),
            id: `ffffffff-0000-4000-8000-${String(i).padStart(12, "0")}`,
          })
        ).seq,
      );
    const served = (await Promise.all(writers)).map((ops) => ops[0]!.seq);
    // Seq 1 was the setup append; the queued writers take the next numbers in arrival order.
    assertServedInOrder("queued writers", served, [2, 3, 4]);
    assertServedInOrder("releaser", releaser, [5, 6, 7, 8, 9]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
