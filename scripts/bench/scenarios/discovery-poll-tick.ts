// One fallback-poll tick of an idle owner session (the status tracker's and the owner watcher's
// watchAll(scope, content: true)) with nothing changed, over a store of M mailboxes of which O are the
// session's own, each holding R retained records (issue #243). Unit of work: one poll tick. fs.watch is
// stubbed, so the tick is the only detector, as on a file system without usable events. Variant
// `--discovery {"pass":"poll-relist"}`: the root's mtime is fresh on every tick, so the cached root listing
// is not trusted (a mailbox was just created).
import { utimesSync } from "node:fs";
import { join } from "node:path";
import type { Counters } from "../counters.ts";
import {
  makeStore,
  manualClock,
  measure,
  OWN_SCOPE,
  prepare,
  runSweeps,
} from "../discovery-lib.ts";

export default {
  name: "discovery-poll-tick",
  unit: "idle poll tick",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const s = await prepare(ctx);
    if ("skipped" in s) return s;
    const { p, m, inst, dir } = s;
    const { clock, tick } = manualClock(m.clock.createNodeClock(), () => Date.now());
    const store = makeStore(m, dir, clock);
    const found = store.scan(OWN_SCOPE, { cached: true }).entries.length; // a running session has scanned
    if (found !== p.own)
      throw new Error(
        `discovery-poll-tick: the own scope shows ${found} of ${p.own} mailboxes; the population is wrong`,
      );
    const stop = store.watchAll(() => {}, { scopeId: OWN_SCOPE, content: true });
    tick(); // the first tick attaches the (stubbed) watches
    const relist = p.pass === "poll-relist";
    const root = join(dir, "mailboxes");
    const result = await runSweeps(
      p,
      (reps) =>
        measure(
          ctx.counters,
          reps,
          () => tick(),
          () => {
            if (relist) {
              const now = new Date();
              utimesSync(root, now, now);
            }
          },
        ),
      inst,
    );
    stop();
    return result;
  },
};
