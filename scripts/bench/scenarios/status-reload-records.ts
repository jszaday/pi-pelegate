// One unfinished child with a few hundred records: the cost of one owner reload. Unit of work: one
// reload (the child gains one record and writes its state, reported through noteMailboxChange, then
// the coalesce window passes). A tree that keeps parsed records of unfinished agents (#210) parses
// only the new one, one that does not parses every record each time, so the cost grows with the
// child's age.
import type { Counters } from "../counters.ts";
import { countReadKinds } from "../read-kinds.ts";
import { loadStatusWorld, Meter } from "../status-world.ts";

export const RECORDS = 300;
const RELOADS = 20;

export default {
  name: "status-reload-records",
  unit: "reload of one long-running child",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    let world: Awaited<ReturnType<typeof loadStatusWorld>>;
    try {
      world = await loadStatusWorld(ctx.tree);
    } catch (error) {
      return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
    }
    const records = ctx.smoke ? 6 : RECORDS;
    const reloads = ctx.smoke ? 2 : RELOADS;
    const { w, tracker, fixtures } = world;
    try {
      const child = await world.launchAgent(w, { label: "long", lifecycle: "running" });
      const requestId = child.requestId as string;
      // Records the child already handled: one request (from launchAgent) plus steers it processed.
      const steerOf = (n: number) => ({
        version: 1,
        id: fixtures.uuid(n),
        runId: child.state.runId,
        ownerSessionId: child.state.ownerSessionId,
        scopeId: child.state.scopeId,
        label: "long",
        createdAt: w.clock.now() + n,
        kind: "steer",
        requestId,
        text: `steer ${n}`,
      });
      for (let n = 1; n < records; n++) {
        const steer = steerOf(n);
        await w.store.append(child.mailbox, "steer", steer);
        await w.store.markProcessed(child.mailbox, "child", steer.id);
      }
      countReadKinds(ctx.counters);
      await tracker.start();
      await world.settle();
      const meter = new Meter(ctx.counters);
      for (let i = 1; i <= reloads; i++) {
        w.clock.advance(1);
        // A busy child gains one record per reload: a tree that caches records parses just that one.
        const added = steerOf(records + i);
        await w.store.append(child.mailbox, "steer", added);
        await w.store.markProcessed(child.mailbox, "child", added.id);
        w.store.writeState(child.mailbox, { ...child.state, updatedAt: w.clock.now() });
        await meter.step(async () => {
          tracker.noteMailboxChange();
          await w.clock.advanceAsync(world.coalesceMs);
          await world.settle();
        });
      }
      const read = meter.counters["read.record"] ?? 0;
      if (read === 0 && !ctx.smoke) {
        throw new Error(
          "status-reload-records: no record was read; the scenario no longer exercises the child",
        );
      }
      return { units: reloads, counters: meter.counters, wallMs: meter.wallMs };
    } finally {
      await tracker.stop();
      w.cleanup();
    }
  },
};
