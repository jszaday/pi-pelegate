// The owner's periodic status scan with many idle children. Unit of work: one scan (the clock moves
// by `health.staleScanMs`, which fires the tracker's interval; nothing in the store changes, and an
// older tree's store watch is off so its poll ticks do not run on the same clock). It
// shows what an unchanged fleet costs per scan: each child's state.json is read and parsed again
// unless the tree skips unchanged files (#212). The children are settled, so their records are
// cached by the tracker already and the state files are the whole cost.
import type { Counters } from "../counters.ts";
import { countReadKinds } from "../read-kinds.ts";
import { ageStates, loadStatusWorld, Meter } from "../status-world.ts";

export const CHILDREN = 32;
const SCANS = 20;

export default {
  name: "status-scan-idle",
  unit: "periodic scan",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    let world: Awaited<ReturnType<typeof loadStatusWorld>>;
    try {
      world = await loadStatusWorld(ctx.tree, { watch: false });
    } catch (error) {
      return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
    }
    const children = ctx.smoke ? 3 : CHILDREN;
    const scans = ctx.smoke ? 2 : SCANS;
    const { w, tracker } = world;
    try {
      const mailboxes: string[] = [];
      for (let i = 0; i < children; i++)
        mailboxes.push(
          (await world.launchAgent(w, { label: `idle-${i}`, lifecycle: "settled" })).mailbox,
        );
      ageStates(w, mailboxes);
      countReadKinds(ctx.counters);
      await tracker.start();
      await world.settle();
      if (tracker.all().length !== children) {
        throw new Error(
          `status-scan-idle: the tracker shows ${tracker.all().length} of ${children} children; the scenario no longer exercises the fleet`,
        );
      }
      const meter = new Meter(ctx.counters);
      for (let i = 0; i < scans; i++) {
        await meter.step(async () => {
          await w.clock.advanceAsync(world.scanMs);
          await world.settle();
        });
      }
      if ((meter.counters["read.state"] ?? 0) === 0 && !ctx.smoke) {
        throw new Error("status-scan-idle: no state.json was read; the scan did not run");
      }
      return { units: scans, counters: meter.counters, wallMs: meter.wallMs };
    } finally {
      await tracker.stop();
      w.cleanup();
    }
  },
};
