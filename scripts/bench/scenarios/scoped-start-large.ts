// A session starting in a store of 500 mailboxes across 8 scopes that an earlier session has already
// used: its first scan of its own scope and its watcher's first signature. Unit of work: one session
// start. Catches a start that opens every other scope's state.json to learn which scope it is in
// (`readFileSync`, `realpathSync` and `statSync` grow with the store, not with the scope).
import { buildLargeStore, countDirents, OWN_SCOPE, SMOKE_MAILBOXES } from "../scoped-store.ts";
import type { Counters } from "../counters.ts";

const STARTS = 5;

export default {
  name: "scoped-start-large",
  unit: "session start",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const { tree, counters, tmpDir } = ctx;
    const starts = ctx.smoke ? 2 : STARTS;
    let big: Awaited<ReturnType<typeof buildLargeStore>>;
    try {
      big = await buildLargeStore(tree, tmpDir, ctx.smoke ? SMOKE_MAILBOXES : undefined);
    } catch (error) {
      return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
    }
    countDirents(counters);
    const start = (): void => {
      const store = big.makeStore();
      store.scan(OWN_SCOPE);
      store.watchAll(() => {}, { scopeId: OWN_SCOPE, content: true })();
    };
    start(); // the earlier session: learns every scope (and writes the scope index where a tree has one)
    counters.reset();
    for (let i = 0; i < starts; i++) start();
    return { units: starts, counters: counters.snapshot() };
  },
};
