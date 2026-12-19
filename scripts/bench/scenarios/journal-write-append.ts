// Cost of one mailbox append with the change journal announcing it (design 12.6: the gate that
// decided whether announcing, then the removed `shadow` mode, could be the default). Unit of work:
// one store.append, which fsyncs the counter, renames the record and fsyncs the directory; the
// notice is one more write. PELEGATE_BENCH_JOURNAL picks real (default), none (baseline on any
// tree) or fsync (the negative control); see journal-write-world.ts. The series opens on a first,
// unmeasured append, so the run times the steady state; the open itself is journal-first-write.
import { join } from "node:path";
import type { Counters } from "../counters.ts";
import { drainCounted, openJournalWriteWorld } from "../journal-write-world.ts";
import { Meter } from "../status-world.ts";

export default {
  name: "journal-write-append",
  unit: "append",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const world = await openJournalWriteWorld(ctx.tree, join(ctx.tmpDir, "data"));
    if ("skipped" in world) return world;
    const { store, mailbox, fixtures } = world;
    const appends = ctx.smoke ? 5 : 300;
    try {
      store.writeState(mailbox, fixtures.agentState());
      await store.append(mailbox, "request", fixtures.request(0));
      world.drain(); // opens the series, unmeasured
      const before = world.written();
      const meter = new Meter(ctx.counters);
      for (let i = 1; i <= appends; i++) {
        const record = fixtures.request(i);
        await meter.step(async () => {
          await store.append(mailbox, "request", record);
        });
      }
      await drainCounted(world, ctx.counters, meter);
      if (world.expectAnnouncing && world.written() - before !== appends) {
        throw new Error(
          `journal-write-append: ${world.written() - before} notices for ${appends} appends; the scenario no longer measures the notice path`,
        );
      }
      return { units: appends, counters: meter.counters, wallMs: meter.wallMs };
    } finally {
      world.close();
    }
  },
};
