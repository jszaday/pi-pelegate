// Shared body of the hc-event status scenarios (#366): what one event of the terminal side (a tracker
// start, an hc reconnect, a child's launch) costs an owner with a fleet of settled and running children.
// Unit of work: one event, from its cause until its coalesced read has run. `fullReads` counts the
// scope listings (`store.scan`), which are the tracker's full reads: the reconcile scheduler does
// not run here. Not a scenario itself.
import type { Counters } from "./counters.ts";
import { countReadKinds } from "./read-kinds.ts";
import { ageStates, loadStatusWorld, Meter } from "./status-world.ts";

const SETTLED = 24;
const RUNNING = 8;
const EVENTS = 20;

type World = Awaited<ReturnType<typeof loadStatusWorld>>;

export interface StatusEvent {
  name: string;
  unit: string;
  /** Work before the event that is not the tracker's, such as a launch's own writes: not measured. */
  prepare?(world: World, i: number): Promise<void>;
  /** The event; the coalesced read it leads to is run and measured after it. */
  event?(world: World): Promise<void>;
  /** How many children this many events add to the fleet's view. */
  adds?(events: number): number;
}

export function statusEventScenario({ name, unit, prepare, event, adds }: StatusEvent) {
  return {
    name,
    unit,
    async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
      let world: World;
      try {
        world = await loadStatusWorld(ctx.tree, { watch: false });
      } catch (error) {
        return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
      }
      const settled = ctx.smoke ? 2 : SETTLED;
      const running = ctx.smoke ? 1 : RUNNING;
      const events = ctx.smoke ? 2 : EVENTS;
      const { w, tracker } = world;
      try {
        const mailboxes: string[] = [];
        for (let i = 0; i < settled + running; i++) {
          const lifecycle = i < settled ? "settled" : "running";
          mailboxes.push((await world.launchAgent(w, { label: `child-${i}`, lifecycle })).mailbox);
        }
        ageStates(w, mailboxes);
        countReadKinds(ctx.counters);
        ctx.counters.wrapMethod(Object.getPrototypeOf(w.store), "scan", "fullReads");
        await tracker.start();
        await world.settle();
        await w.clock.advanceAsync(world.coalesceMs);
        const meter = new Meter(ctx.counters);
        for (let i = 0; i < events; i++) {
          await prepare?.(world, i);
          await meter.step(async () => {
            await event?.(world);
            await world.settle();
            await w.clock.advanceAsync(world.coalesceMs);
            await world.settle();
          });
        }
        const expected = settled + running + (adds?.(events) ?? 0);
        if (tracker.all().length !== expected)
          throw new Error(
            `${name}: the tracker shows ${tracker.all().length} of ${expected} children; the scenario no longer exercises the fleet`,
          );
        return { units: events, counters: meter.counters, wallMs: meter.wallMs };
      } finally {
        await tracker.stop();
        w.cleanup();
      }
    },
  };
}
