// status-reload-burst with the change named, as the change journal names it (#280): one child's
// state write among many, reported through noteMailboxChange(mailbox), then the coalesce window
// passes. Unit of work: one reload. A tree that re-reads only the named mailbox (#211) lists and
// checks that one agent; an older tree ignores the name and reloads every agent, as the anonymous
// scenario does. A tree with the scope index (#211, second half) does not list the scope either:
// it reads the named state alone. An older tree's store watch is off (#340 removed it), so the
// named call is the only trigger; a tree's journal path adds one follower callback per poll to
// this, which is not measured here.
// Every child is settled, as in status-reload-burst, so the saving measured is mostly the finished
// agents' content signature checks (a directory listing and stats each; one store call per reload
// since #355, one per agent before) that a full reload makes;
// an unfinished child's full reload costs a records and processed listing instead, which this
// scenario does not show (status-reload-records covers one busy unfinished child).
import type { Counters } from "../counters.ts";
import { countReadKinds } from "../read-kinds.ts";
import { ageStates, loadStatusWorld, Meter } from "../status-world.ts";

const CHILDREN = 32;
const RELOADS = 50;

export default {
  name: "status-reload-named",
  unit: "reload after one named state write",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    let world: Awaited<ReturnType<typeof loadStatusWorld>>;
    try {
      world = await loadStatusWorld(ctx.tree, { watch: false });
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
          tracker.noteMailboxChange(busy.mailbox);
          await w.clock.advanceAsync(world.coalesceMs);
          await world.settle();
        });
      }
      if ((meter.counters["read.state"] ?? 0) === 0) {
        throw new Error("status-reload-named: no state.json was read; no reload ran");
      }
      return { units: reloads, counters: meter.counters, wallMs: meter.wallMs };
    } finally {
      await tracker.stop();
      w.cleanup();
    }
  },
};
