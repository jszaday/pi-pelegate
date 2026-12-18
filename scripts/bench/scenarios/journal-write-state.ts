// Cost of one state.json write with the change journal announcing it (design 12.6; the hot write of a
// running child). Unit of work: one store.writeState (atomic write, fsyncs, rename) plus its notice.
// PELEGATE_BENCH_JOURNAL picks real (default), none (baseline on any tree) or fsync (the negative
// control); see journal-write-world.ts. The series opens on a first, unmeasured write.
import { join } from "node:path";
import type { Counters } from "../counters.ts";
import { drainCounted, openJournalWriteWorld } from "../journal-write-world.ts";
import { Meter } from "../status-world.ts";

export default {
  name: "journal-write-state",
  unit: "state write",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const world = await openJournalWriteWorld(ctx.tree, join(ctx.tmpDir, "data"));
    if ("skipped" in world) return world;
    const { store, mailbox, fixtures } = world;
    const writes = ctx.smoke ? 5 : 300;
    try {
      store.writeState(mailbox, fixtures.agentState());
      world.drain(); // opens the series, unmeasured
      const before = world.written();
      const meter = new Meter(ctx.counters);
      for (let i = 1; i <= writes; i++) {
        const state = fixtures.agentState({ updatedAt: 1700000000000 + i });
        await meter.step(async () => {
          store.writeState(mailbox, state);
        });
      }
      await drainCounted(world, ctx.counters, meter);
      if (world.expectAnnouncing && world.written() - before !== writes) {
        throw new Error(
          `journal-write-state: ${world.written() - before} notices for ${writes} writes; the scenario no longer measures the notice path`,
        );
      }
      return { units: writes, counters: meter.counters, wallMs: meter.wallMs };
    } finally {
      world.close();
    }
  },
};
