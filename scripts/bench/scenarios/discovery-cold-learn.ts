// The learning pass of a session that starts on a populated store: a new store instance (empty
// in-memory caches) runs the first scoped scan and attaches the content watch, which learns the scope of
// every directory. Unit of work: one session start. `pass: "cold-index"` (default) starts with the scope
// index file present, `"cold-noindex"` with it absent (first session, or a build without the index).
import { rmSync } from "node:fs";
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
  name: "discovery-cold-learn",
  unit: "session start",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const s = await prepare(ctx);
    if ("skipped" in s) return s;
    const { p, m, inst, dir } = s;
    const { clock } = manualClock(m.clock.createNodeClock(), () => Date.now());
    const indexFile = join(dir, "mailbox-scope-index.json");
    const noIndex = p.pass === "cold-noindex";
    const start = () => {
      const store = makeStore(m, dir, clock);
      const found = store.scan(OWN_SCOPE, { cached: true }).entries.length;
      if (found !== p.own)
        throw new Error(`discovery-cold-learn: the own scope shows ${found} of ${p.own} mailboxes`);
      store.watchAll(() => {}, { scopeId: OWN_SCOPE, content: true })();
    };
    rmSync(indexFile, { force: true });
    if (!noIndex) start(); // a first session writes the index the measured ones read
    return runSweeps(
      p,
      (reps) =>
        measure(ctx.counters, reps, start, () => {
          if (noIndex) rmSync(indexFile, { force: true });
        }),
      inst,
    );
  },
};
