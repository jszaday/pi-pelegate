// The reconcile scan's cost against docs/design-mailbox-journal.md section 5.6: the scoped scan is 34
// file-system calls fresh at every store size from 8 to 1024 mailboxes (8 of them the session's own),
// and 33 since #340 removed the root-listing cache, whose stat of the root every scan paid,
// counted with the bench's counters (`metaOps`: stat, lstat, readdir, open, readFile, exists, access;
// scripts/bench/discovery-lib.ts). It runs in this test's process, which the counters instrument for
// its whole life, and the scans are triggered as the scheduler runs them after a follower gap: the
// clock does not move and the root's mtime is an hour old, as a store whose root nothing changed,
// and one root listing per scan shows that every scan lists the root. The bench scenario
// `discovery-scoped-scan` with pass `scan-fresh` measures the same scan; `npm run bench` does not
// forward `--discovery` (#305), so reach that pass through `scripts/bench/discovery-grid.ts` or
// `node scripts/bench/child.ts --scenario discovery-scoped-scan --discovery '{"pass":"scan-fresh"}'`.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { installCounters } from "../scripts/bench/counters.ts";
import {
  instrument,
  loadModules,
  makeStore,
  measure,
  OWN_SCOPE,
} from "../scripts/bench/discovery-lib.ts";

const repo = join(import.meta.dirname, "..");
const OWN = 8;
const HOUR = 3_600_000;
const SCANS = 3;

const counters = installCounters();
instrument(counters);
const loaded = await loadModules(repo);
if ("skipped" in loaded) throw new Error(loaded.skipped);
const m = loaded;
const { createReconcileScheduler } =
  await import("../packages/pelegate/src/services/journal-reconcile.ts");
const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * `mailboxes` mailboxes, the first OWN in the session's scope and the rest in seven others, each a
 * directory with a state file written directly (the store's writeState fsyncs, which only costs
 * time here: the scan reads the same file either way). The root and states are an hour old.
 */
function populate(mailboxes: number): string {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-reconcile-cost-"));
  dirs.push(dir);
  // pelegate-real-time: this store only names mailbox paths here; nothing reads or waits on its clock
  const writer = makeStore(m, dir, m.clock.createNodeClock(), false);
  const old = new Date(Date.now() - HOUR);
  for (let n = 0; n < mailboxes; n++) {
    const scopeId = n < OWN ? OWN_SCOPE : `bench-scope-${1 + (n % 7)}`;
    const label = `agent-${n}`;
    const box: string = writer.locate(scopeId, label);
    mkdirSync(box, { recursive: true });
    const state = {
      version: 1,
      runId: `00000000-0000-4000-8000-${String(100000 + n).padStart(12, "0")}`,
      ownerSessionId: `${scopeId}-owner`,
      scopeId,
      label,
      piSessionId: `pi-${n}`,
      definition: "scout",
      cwd: "/work",
      depth: 1,
      lifecycle: "settled",
      updatedAt: Date.now() - HOUR,
    };
    writeFileSync(join(box, "state.json"), JSON.stringify(state));
    utimesSync(join(box, "state.json"), old, old);
    utimesSync(box, old, old);
  }
  utimesSync(join(dir, "mailboxes"), old, old);
  return dir;
}

/** Per-scan counters of SCANS gap-triggered scans after the start scan. */
async function scanCost(mailboxes: number): Promise<Record<string, number>> {
  const dir = populate(mailboxes);
  const now = Date.now();
  const timers: { due: number; fn: () => void; live: boolean }[] = [];
  const clock = {
    now: () => now,
    setTimeout(fn: () => void, ms: number) {
      const timer = { due: now + ms, fn, live: true };
      timers.push(timer);
      return { cancel: () => void (timer.live = false) };
    },
  };
  const runDue = (): void => {
    for (let t = timers.find((x) => x.live && x.due <= now); t;) {
      t.live = false;
      t.fn();
      t = timers.find((x) => x.live && x.due <= now);
    }
  };
  let deliver: ((batch: unknown) => void) | undefined;
  const scheduler = createReconcileScheduler({
    clock: clock as never,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    settings: m.schema.DEFAULTS,
    store: makeStore(m, dir, clock),
    scopeId: OWN_SCOPE,
    follower: {
      subscribe: (fn: (batch: unknown) => void) => ((deliver = fn), () => undefined),
      poll() {},
      close() {},
    } as never,
  });
  const found: number[] = [];
  scheduler.subscribe((scan) => void found.push(scan.entries.length));
  await scheduler.start();
  runDue(); // the start scan: learns every scope
  const gap = {
    at: now,
    active: true,
    complete: true,
    changed: [],
    reconcile: [{ kind: "gap", series: "h/s", reason: "corrupt", segment: 1, offset: 0 }],
    series: { found: 0, created: 0, tornCompleted: 0 },
  };
  const reps = await measure(counters, SCANS, () => {
    deliver?.(gap);
    runDue();
  });
  await scheduler.stop();
  assert.deepEqual(found, Array(SCANS + 1).fill(OWN), "every scan found the session's mailboxes");
  const total: Record<string, number> = {};
  for (const rep of reps)
    for (const [k, v] of Object.entries(rep.counters)) total[k] = (total[k] ?? 0) + v;
  return Object.fromEntries(Object.entries(total).map(([k, v]) => [k, v / SCANS]));
}

for (const mailboxes of [256, 1024]) {
  test(`a reconcile scan over ${mailboxes} mailboxes costs 33 calls (section 5.6, less the root stat of #340) and lists the root once`, async () => {
    const unit = await scanCost(mailboxes);
    assert.equal(unit.metaOps, 33, "the fresh scoped scan is 33 calls at every size");
    assert.equal(unit.readdirSync, 1, "one root listing per scan, with the root unchanged");
    assert.equal(unit.direntsListed, mailboxes, "the listing names every mailbox in the root");
    assert.equal(unit.readFileSync, OWN, "only the session's own states are read");
  });
}
