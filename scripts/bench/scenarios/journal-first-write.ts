// Cost of a process's first store write with the change journal on: the lazy open of the series (the
// migration with its lock, the marker, the series lock, the segment header fsync, the presence
// record). Unit of work: one first writeState on a fresh data root with a fresh notifier. The parent
// tree has no notifier, so its row is the plain first write. PELEGATE_BENCH_JOURNAL as in
// journal-write-world.ts.
import { join } from "node:path";
import type { Counters } from "../counters.ts";
import { drainCounted, openJournalWriteWorld } from "../journal-write-world.ts";
import { Meter } from "../status-world.ts";

export default {
  name: "journal-first-write",
  unit: "first write",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const firsts = ctx.smoke ? 2 : 20;
    const meter = new Meter(ctx.counters);
    for (let i = 0; i < firsts; i++) {
      const world = await openJournalWriteWorld(ctx.tree, join(ctx.tmpDir, `data-${i}`));
      if ("skipped" in world) return world;
      try {
        const state = world.fixtures.agentState();
        await meter.step(async () => {
          world.store.writeState(world.mailbox, state);
        });
        await drainCounted(world, ctx.counters, meter);
        if (world.expectAnnouncing && world.written() !== 1) {
          throw new Error(
            `journal-first-write: ${world.written()} notices after the first write; the notifier did not open`,
          );
        }
      } finally {
        world.close();
      }
    }
    return { units: firsts, counters: meter.counters, wallMs: meter.wallMs };
  },
};
