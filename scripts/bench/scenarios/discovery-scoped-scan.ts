// One scoped MailboxStore.scan of a warm session (the status tracker's reload and periodic scan use
// `cached: true`) over M mailboxes, O of them the session's own, each with R retained records. Unit of
// work: one scan. Variant `--discovery {"pass":"scan-fresh"}` reads every state.json again (the
// retention and delivery paths).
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
  name: "discovery-scoped-scan",
  unit: "scoped scan",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const s = await prepare(ctx);
    if ("skipped" in s) return s;
    const { p, m, inst, dir } = s;
    const cached = p.pass !== "scan-fresh";
    const { clock } = manualClock(m.clock.createNodeClock(), () => Date.now());
    const store = makeStore(m, dir, clock);
    const found = store.scan(OWN_SCOPE, { cached }).entries.length;
    if (found !== p.own)
      throw new Error(
        `discovery-scoped-scan: the own scope shows ${found} of ${p.own} mailboxes; the population is wrong`,
      );
    return runSweeps(
      p,
      (reps) => measure(ctx.counters, reps, () => void store.scan(OWN_SCOPE, { cached })),
      inst,
    );
  },
};
