// One reconcile scan (docs/design-mailbox-journal.md section 5.6, #278) as the scheduler runs it right
// after the journal follower reports a gap, over M mailboxes, O of them the session's own, each with R
// retained records. Unit of work: one scan, a fresh scoped scan whose root listing is forced; an
// interval scan is the same scan. The clock does not move between scans and the root's mtime is an
// hour old, so the root-listing cache is warm and trusted: a scan that reused it would list the root no
// more (readdirSync 0 per scan). (At the defaults an interval scan comes `journal.reconcileMs` after
// the last, which equals `mailbox.rootRelistMaxMs`, so it would miss the cache anyway.)
import type { Counters } from "../counters.ts";
import { importFrom } from "../load-tree.ts";
import { makeStore, measure, OWN_SCOPE, prepare, runSweeps } from "../discovery-lib.ts";

/** A clock whose timers fire when the scenario moves its time. */
function steppedClock(real: any) {
  let now = Date.now();
  let timers: { due: number; fn: () => void; live: boolean }[] = [];
  const clock = {
    ...real,
    now: () => now,
    setTimeout(fn: () => void, ms: number) {
      const timer = { due: now + ms, fn, live: true };
      timers.push(timer);
      return {
        cancel() {
          timer.live = false;
        },
      };
    },
  };
  const advance = (ms: number): void => {
    now += ms;
    for (;;) {
      const due = timers.filter((t) => t.live && t.due <= now).sort((a, b) => a.due - b.due)[0];
      if (!due) break;
      due.live = false;
      due.fn();
    }
    timers = timers.filter((t) => t.live);
  };
  return { clock, advance };
}

export default {
  name: "discovery-reconcile-scan",
  unit: "reconcile scan",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    let reconcile: any;
    try {
      reconcile = await importFrom(ctx.tree, "packages/pelegate/src/services/journal-reconcile.ts");
    } catch (error) {
      return { skipped: `no reconcile scheduler in this tree: ${String(error).split("\n")[0]}` };
    }
    const s = await prepare(ctx);
    if ("skipped" in s) return s;
    const { p, m, inst, dir } = s;
    const { clock, advance } = steppedClock(m.clock.createNodeClock());
    const store = makeStore(m, dir, clock);
    const settings = m.schema.DEFAULTS;
    const silent = { debug() {}, info() {}, warn() {}, error() {} };
    // A follower that delivers only what the scenario hands it.
    let deliver: ((batch: unknown) => void) | undefined;
    const follower = {
      subscribe(fn: (batch: unknown) => void) {
        deliver = fn;
        return () => (deliver = undefined);
      },
      poll() {},
      close() {},
    };
    const gap = Object.freeze({
      at: 0,
      active: true,
      complete: true,
      changed: [],
      reconcile: [{ kind: "gap", series: "h/s", reason: "corrupt", segment: 1, offset: 0 }],
      series: { found: 0, created: 0, tornCompleted: 0 },
    });
    const scheduler = reconcile.createReconcileScheduler({
      clock,
      logger: silent,
      settings,
      store,
      scopeId: OWN_SCOPE,
      follower,
    });
    // The scheduler catches a subscriber's throw, so a wrong scan is recorded and thrown from here.
    let scans = 0;
    let wrong: string | undefined;
    scheduler.subscribe((scan: { entries: readonly unknown[] }) => {
      scans += 1;
      if (scan.entries.length !== p.own)
        wrong = `discovery-reconcile-scan: the scan found ${scan.entries.length} of ${p.own} own mailboxes; the population is wrong`;
    });
    const check = (): void => {
      if (wrong) throw new Error(wrong);
    };
    await scheduler.start();
    advance(0); // the start scan: warms the root-listing cache and learns every scope
    check();
    if (scans !== 1) throw new Error(`discovery-reconcile-scan: ${scans} start scans, expected 1`);
    const result = await runSweeps(
      p,
      (reps) =>
        measure(ctx.counters, reps, () => {
          const before = scans;
          deliver?.(gap);
          advance(0);
          check();
          if (scans !== before + 1)
            throw new Error(
              `discovery-reconcile-scan: one gap ran ${scans - before} scans, expected 1`,
            );
        }),
      inst,
    );
    await scheduler.stop();
    return result;
  },
};
