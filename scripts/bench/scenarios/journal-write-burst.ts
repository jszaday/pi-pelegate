// Cost of a burst of store writes with the change journal announcing them, timed until the notices
// are all written: the queue's worst case (#254, design 12.6). Unit of work: BURST_SIZE appends and
// BURST_SIZE state writes in a row, from the first call until the notifier has drained and every
// notice is on disk (the drain is inside the timed section, so a deferred drain cannot hide its
// cost). On a tree without a notifier, or with PELEGATE_BENCH_JOURNAL=none, the same burst is timed
// with nothing to drain. PELEGATE_BENCH_JOURNAL as in journal-write-world.ts; the fsync control
// adds an fsync per notice and so makes this scenario slower too.
import { join } from "node:path";
import type { Counters } from "../counters.ts";
import { openJournalWriteWorld, type JournalWriteWorld } from "../journal-write-world.ts";
import { Meter } from "../status-world.ts";

/** Bench workload size (appends, and state writes, per burst); not a product setting. */
export const BURST_SIZE = 64;

/** Runs one burst inside `meter`'s timed section, the drain included. */
export async function timeBurst(
  world: Pick<JournalWriteWorld, "store" | "mailbox" | "fixtures" | "drain">,
  meter: Meter,
  size: number,
  firstId: number,
): Promise<void> {
  await meter.step(async () => {
    for (let i = 0; i < size; i++) {
      await world.store.append(world.mailbox, "request", world.fixtures.request(firstId + i));
      world.store.writeState(
        world.mailbox,
        world.fixtures.agentState({ updatedAt: 1700000000000 + firstId + i }),
      );
    }
    world.drain();
  });
}

export default {
  name: "journal-write-burst",
  unit: "burst",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const world = await openJournalWriteWorld(ctx.tree, join(ctx.tmpDir, "data"));
    if ("skipped" in world) return world;
    const bursts = ctx.smoke ? 2 : 10;
    try {
      world.store.writeState(world.mailbox, world.fixtures.agentState());
      world.drain(); // opens the series, unmeasured
      const before = world.written();
      const meter = new Meter(ctx.counters);
      for (let b = 0; b < bursts; b++)
        await timeBurst(world, meter, BURST_SIZE, 1 + b * BURST_SIZE);
      const notices = world.written() - before;
      if (world.expectAnnouncing && notices !== bursts * BURST_SIZE * 2) {
        throw new Error(
          `journal-write-burst: ${notices} notices for ${bursts * BURST_SIZE * 2} writes; the scenario no longer measures the notice path`,
        );
      }
      return { units: bursts, counters: meter.counters, wallMs: meter.wallMs };
    } finally {
      world.close();
    }
  },
};
