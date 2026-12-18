// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: moved out of lock.test.ts.
// Exhaustive interleavings of stale recovery among up to three nested recoverers. It runs about
// 900 recoveries, so it has a file of its own and its own test-timeout budget: in lock.test.ts it
// pushed that file past the timeout under the load of a full validate run.
import { equal } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { acquireProcessLock, claimProcessLock, ProcessLockOccupiedError } from "./lock.ts";

function temporaryPath(): string {
  return join(mkdtempSync(join(tmpdir(), "pelegate-lock-")), "lock");
}

test("stale recovery interleaved with competing recoverers never yields two leases or a stranded lock", (t) => {
  const names = ["readdirSync", "readFileSync", "renameSync", "unlinkSync", "rmdirSync"] as const;
  const originals = Object.fromEntries(names.map((name) => [name, fs[name]])) as Record<
    (typeof names)[number],
    (...args: unknown[]) => unknown
  >;
  const path = temporaryPath();
  const stale = `2147483647-${randomUUID()}`;
  const actors: { count: number }[] = [];
  let plan: number[] = [];
  let leases: ReturnType<typeof acquireProcessLock>[] = [];
  // The most fs operations seen at each nesting depth in the current run.
  let ops: number[] = [];
  const setup = () => {
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, 0o700);
    writeFileSync(join(path, stale), JSON.stringify({ pid: 2147483647, id: stale.slice(11) }));
  };
  const actor = () => {
    actors.push({ count: 0 });
    try {
      leases.push(acquireProcessLock(path));
    } catch (error) {
      if (!(error instanceof ProcessLockOccupiedError)) throw error;
    } finally {
      actors.pop();
    }
  };
  for (const name of names)
    t.mock.method(fs, name, (...args: unknown[]) => {
      const depth = actors.length - 1;
      if (depth >= 0 && String(args[0]).startsWith(dirname(path))) {
        const self = actors[depth]!;
        ops[depth] = Math.max(ops[depth] ?? 0, self.count + 1);
        if (self.count++ === plan[depth]) actor();
      }
      return originals[name]!(...args);
    });
  syncBuiltinESMExports();
  try {
    const run = (next: number[]) => {
      plan = next;
      leases = [];
      ops = [];
      setup();
      actor();
      equal(leases.length <= 1, true, `two leases for plan ${JSON.stringify(next)}`);
      for (const lease of leases.splice(0)) lease.release();
      // Nothing may be stranded: after every lease is released a fresh claim succeeds.
      claimProcessLock(path)();
      return ops;
    };
    const total = run([])[0] ?? 0;
    equal(total > 5, true, "fs operations of a recovery were not observed");
    // A step past the last operation an actor makes never starts the next actor, so that run
    // repeats the shorter plan exactly. Each depth is bounded by the operations the run one
    // level up observed at that depth, which covers every distinct interleaving once.
    for (let k = 0; k < total; k++) {
      const second = run([k])[1] ?? 0;
      for (let j = 0; j < second; j++) {
        const third = run([k, j])[2] ?? 0;
        for (let l = 0; l < third; l++) run([k, j, l]);
      }
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});
