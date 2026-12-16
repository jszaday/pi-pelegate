// A burst of store changes in one child's mailbox while the owner shows many children. Unit of work:
// one reload (a state write by one child, reported through noteMailboxChange, then the coalesce
// window passes). A tree that re-reads only the changed mailbox (#211) parses one state.json per
// reload, one that rescans the scope parses every child's (#212 would skip the unchanged ones).
// Children are settled, so records are cached by the tracker and the state files are the cost.
import type { Counters } from "../counters.ts";
import { countReadKinds } from "../read-kinds.ts";
import { ageStates, loadStatusWorld, Meter } from "../status-world.ts";

export const CHILDREN = 32;
const RELOADS = 50;

export default {
  name: "status-reload-burst",
  unit: "reload after one state write",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    let world: Awaited<ReturnType<typeof loadStatusWorld>>;
    try {
      world = await loadStatusWorld(ctx.tree);
    } catch (error) {
      return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
    }
    const children = ctx.smoke ? 3 : CHILDREN;
    const reloads = ctx.smoke ? 2 : RELOADS;
    const { w, tracker } = world;
    try {
      const busy = await world.launchAgent(w, { label: "busy", lifecycle: "settled" });
      const idle: string[] = [];
      for (let i = 1; i < children; i++)
        idle.push(
          (await world.launchAgent(w, { label: `idle-${i}`, lifecycle: "settled" })).mailbox,
        );
      // The idle children's files are old, as a running fleet's are; the busy child's stays fresh.
      ageStates(w, idle);
      countReadKinds(ctx.counters);
      await tracker.start();
      await world.settle();
      const meter = new Meter(ctx.counters);
      for (let i = 1; i <= reloads; i++) {
        // The write is the child's own work, not the owner's: it is outside the measured step.
        w.clock.advance(1);
        w.store.writeState(busy.mailbox, { ...busy.state, updatedAt: w.clock.now() });
        await meter.step(async () => {
          tracker.noteMailboxChange();
          await w.clock.advanceAsync(world.coalesceMs);
          await world.settle();
        });
      }
      if ((meter.counters["read.state"] ?? 0) === 0) {
        throw new Error("status-reload-burst: no state.json was read; no reload ran");
      }
      return { units: reloads, counters: meter.counters, wallMs: meter.wallMs };
    } finally {
      await tracker.stop();
      w.cleanup();
    }
  },
};
