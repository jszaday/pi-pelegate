// An idle owner session watching its own scope in a store of 500 mailboxes across 8 scopes. Unit of
// work: one backstop poll tick with nothing changed. Catches a poll that lists the whole mailbox root
// (or reads other scopes' state) on every tick: `direntsListed` is what a listing of a big root costs
// (on NFS, round trips), and readdirSync counts are equal when only the entries differ.
import { buildLargeStore, countDirents, OWN_SCOPE } from "../scoped-store.ts";
import type { Counters } from "../counters.ts";

const TICKS = 50;

export default {
  name: "scoped-watch-large",
  unit: "idle poll tick",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string }) {
    const { tree, counters, tmpDir } = ctx;
    let big: Awaited<ReturnType<typeof buildLargeStore>>;
    try {
      big = await buildLargeStore(tree, tmpDir);
    } catch (error) {
      return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
    }
    countDirents(counters);
    const store = big.makeStore();
    store.scan(OWN_SCOPE);
    const stop = store.watchAll(() => {}, { scopeId: OWN_SCOPE, content: true });
    big.tick(); // the first tick may attach watches
    counters.reset();
    for (let i = 0; i < TICKS; i++) big.tick();
    const measured = counters.snapshot();
    stop();
    return { units: TICKS, counters: measured };
  },
};
