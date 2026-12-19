// The owner's periodic status scan over children that finished for good. Unit of work: one scan (the
// clock moves by `health.staleScanMs`, which fires the tracker's interval; nothing in the store
// changes). Each child is settled with no active request and its terminal finished, as a child whose
// terminal closed on its result is until retention removes it. It shows what a long-lived owner's
// history costs per scan: before #364 every such child went through settlement on every scan (a fresh
// state read, then a full read of the scope), so the scan's work grew with children × mailboxes.
// `status-scan-idle` is the same fleet with live terminals, which no scan ever settles.
import type { Counters } from "../counters.ts";
import { countReadKinds } from "../read-kinds.ts";
import { ageStates, loadStatusWorld, Meter } from "../status-world.ts";

export const CHILDREN = 32;
const SCANS = 20;

export default {
  name: "status-scan-settled",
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
    const hc = (w as unknown as { hc: { exit(id: string): void } }).hc;
    try {
      const mailboxes: string[] = [];
      for (let i = 0; i < children; i++) {
        const child = (await world.launchAgent(w, {
          label: `done-${i}`,
          lifecycle: "settled",
          withRequest: false,
        })) as { mailbox: string; term?: { address: string } };
        if (child.term === undefined)
          throw new Error("status-scan-settled: the tree's launchAgent ran no terminal");
        hc.exit(child.term.address);
        mailboxes.push(child.mailbox);
      }
      ageStates(w, mailboxes);
      countReadKinds(ctx.counters);
      await tracker.start();
      await world.settle();
      const shown = tracker.all() as { lifecycle?: string; liveness?: string }[];
      if (
        shown.length !== children ||
        !shown.every((s) => s.lifecycle === "settled" && s.liveness === "finished")
      ) {
        throw new Error(
          `status-scan-settled: the tracker shows ${shown.length} of ${children} children, not all settled with a finished terminal; the scenario no longer exercises the fleet`,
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
        throw new Error("status-scan-settled: no state.json was read; the scan did not run");
      }
      return { units: scans, counters: meter.counters, wallMs: meter.wallMs };
    } finally {
      await tracker.stop();
      w.cleanup();
    }
  },
};
