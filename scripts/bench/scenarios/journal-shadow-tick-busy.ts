// One busy poll tick of the owner's journal shadow over 32 series (#276: the follower extracted from the
// shadow must not change its cost). Unit of work: one shadow poll; see journal-shadow-world.ts.
import type { Counters } from "../counters.ts";
import { runShadowTicks } from "../journal-shadow-world.ts";

export default {
  name: "journal-shadow-tick-busy",
  unit: "busy shadow poll tick",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    return runShadowTicks(ctx, "busy");
  },
};
