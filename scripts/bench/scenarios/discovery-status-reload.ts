// One status reload of an owner with O finished own-scope agents (R retained records each) among M
// mailboxes: what the tracker does after any store event (issue #211). Unit of work: one reload.
// `pass: "reload-idle"` (default): nothing changed since the last reload. `"reload-1change"`: one agent
// wrote its state first. An older tree's store watch is off (#340 removed it), so only the reload
// itself is measured.
import type { Counters } from "../counters.ts";
import { loadModules, measure, params, populate, instrument, runSweeps } from "../discovery-lib.ts";
import { loadStatusWorld } from "../status-world.ts";

export default {
  name: "discovery-status-reload",
  unit: "status reload",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const p = params(ctx.smoke);
    const m = await loadModules(ctx.tree);
    if ("skipped" in m) return m;
    const inst = instrument(ctx.counters);
    let world: Awaited<ReturnType<typeof loadStatusWorld>>;
    try {
      world = await loadStatusWorld(ctx.tree, { watch: false });
    } catch (error) {
      return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
    }
    const { w, tracker } = world;
    try {
      const ids = w.identity as { scopeId: string; sessionId: string };
      const boxes = populate(m, w.store, w.dir, {
        mailboxes: p.mailboxes,
        own: p.own,
        records: p.records,
        foreignRecords: p.foreignRecords,
        ownScope: ids.scopeId,
        ownOwner: ids.sessionId,
        now: w.clock.now(),
      });
      await tracker.start();
      await world.settle();
      if (tracker.all().length !== p.own)
        throw new Error(
          `discovery-status-reload: the tracker shows ${tracker.all().length} of ${p.own} agents; the scenario no longer exercises the fleet`,
        );
      const change = p.pass === "reload-1change";
      let turn = 0;
      const result = await runSweeps(
        p,
        (reps) =>
          measure(
            ctx.counters,
            reps,
            async () => {
              tracker.noteMailboxChange();
              await w.clock.advanceAsync(world.coalesceMs);
              await world.settle();
            },
            () => {
              if (!change) return;
              const box = boxes[turn++ % boxes.length]!;
              const state = w.store.readState(box);
              w.store.writeState(box, { ...state, updatedAt: w.clock.now() + turn });
            },
          ),
        inst,
      );
      return result;
    } finally {
      await tracker.stop();
      w.cleanup();
    }
  },
};
