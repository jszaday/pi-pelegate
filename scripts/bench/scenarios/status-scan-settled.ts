// The owner's periodic status work over children that finished for good. Unit of work: one health
// interval (the clock moves by `health.staleScanMs`, which fires the tracker's periodic scan;
// nothing in the store changes), the reconcile scans that fall within it included, as in
// `status-scan-idle`. Each child is settled with no active request and its terminal finished, as
// a child whose terminal closed on its result is until retention removes it. It shows what a
// long-lived owner's history costs per interval: before #364 every such child went through
// settlement on every scan (a fresh state read, then a full read of the scope), so the scan's work
// grew with children × mailboxes; before #365 the tracker also listed the scope at every periodic
// scan and again after each reconcile scan. `status-scan-idle` is the same fleet with live
// terminals, which no scan ever settles.
import type { Counters } from "../counters.ts";
import { countReadKinds } from "../read-kinds.ts";
import { ageStates, loadStatusWorld, Meter } from "../status-world.ts";

export const CHILDREN = 32;
const SCANS = 20;

export default {
  name: "status-scan-settled",
  unit: "health interval",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    let world: Awaited<ReturnType<typeof loadStatusWorld>>;
    try {
      world = await loadStatusWorld(ctx.tree, { watch: false, reconcile: true });
    } catch (error) {
      return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
    }
    const children = ctx.smoke ? 3 : CHILDREN;
    // Smoke: three intervals, so the reconcile scan due after two (journal.reconcileMs is two
    // health.staleScanMs at the shipped settings) falls inside the run, not on its last instant.
    const scans = ctx.smoke ? 3 : SCANS;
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
      await world.startReconcile();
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
      await world.stopReconcile();
      await tracker.stop();
      w.cleanup();
    }
  },
};
