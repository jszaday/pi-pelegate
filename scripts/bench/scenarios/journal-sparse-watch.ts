// Sparse activity over a large historical tree, discovered through fs.watch (issue #275): the local
// file system case, where a write wakes the owner's watchers at once. The companion of
// journal-sparse-poll (the network file system case, poll only); the world is the same
// (sparse-history-world.ts), here on the real clock with real fs.watch.
//
// Unit of work: one write by an active agent, alternating a state write and an owner message over
// the active agents, `samples` of them. After each write the scenario waits until the owner has
// discovered it (or `timeoutMs`, which counts it in `missed.*`), then for the owner's own follow-up
// to finish: the notice coalescing window (mailbox.noticeCoalesceMs, after which the owner marks
// the message processed) and the status reload (ui.statusReloadCoalesceMs), plus a margin. The
// counters are the owner's work per write over those windows, so they show what one write costs the
// event-driven walk at this tree size. `info.latencyMs` is write-to-discovery latency in real
// milliseconds (no wall time is reported: the window is mostly waiting), measured from the write's return (the record or state is durable) to the owner
// watcher handing the message to the owner's notices, or the status view showing the state.
//
// The fallback poll is moved out of the window (watchFallbackPollMs and its maximum set to an
// hour), as idle-watch does, so the counters do not depend on how long the window took: the poll's
// own cost is what journal-sparse-poll measures. The journal shadow keeps its shipped intervals;
// its comparisons may still be pending at close (`shadow.pending`) because the grace window is real
// time here, so the shadow's agreement counters are journal-sparse-poll's to report.
// Parameters: PELEGATE_BENCH_SPARSE.
import type { Counters } from "../counters.ts";
import { instrument, openSparseWorld, sparseParams, summarize } from "../sparse-history-world.ts";

const SHADOW_KEYS = ["matched", "unannounced", "unattributed", "noticeOnly", "gaps", "pending"];
/** Out of the window: the fallback poll must not fire while writes are measured. */
const POLL_OUT_OF_WINDOW_MS = 3_600_000;
/** Added to the owner's coalescing windows before the next write (timer slack on a loaded host). */
const MARGIN_MS = 100;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export default {
  name: "journal-sparse-watch",
  unit: "write",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const p = sparseParams(ctx.smoke);
    instrument(ctx.counters, false);
    const world = await openSparseWorld(ctx, p, {
      fakeClock: false,
      settingsPatch: (s) => {
        s.mailbox.watchFallbackPollMs = POLL_OUT_OF_WINDOW_MS;
        s.mailbox.watchFallbackPollMaxMs = POLL_OUT_OF_WINDOW_MS;
      },
    });
    if ("skipped" in world) return world;
    if (p.samples < 1) throw new Error("journal-sparse-watch: samples must be at least 1");
    const { settings, meter } = world;
    const followUpMs =
      Math.max(settings.mailbox.noticeCoalesceMs, settings.ui.statusReloadCoalesceMs) + MARGIN_MS;

    const startMark = meter.mark();
    const startedAt = performance.now();
    await world.start();
    await sleep(followUpMs);
    const startup = { counters: meter.since(startMark), wallMs: performance.now() - startedAt };

    const mark = meter.mark();
    const missed = { state: 0, record: 0 };
    for (let i = 0; i < p.samples; i++) {
      const agent = world.active[Math.floor(i / 2) % world.active.length]!;
      const kind = i % 2 === 0 ? "state" : "record";
      const { found } = await world.write(agent, kind);
      // This write alone: one still undiscovered at its timeout is missed once, and a write missed
      // earlier does not hold up or count against the later ones.
      const discovered = await Promise.race([
        found.then(() => true),
        sleep(p.timeoutMs).then(() => false),
      ]);
      if (!discovered) missed[kind] += 1;
      await sleep(followUpMs);
    }
    const counters = meter.since(mark);
    const shadow = await world.stop();

    if (p.mode !== "scan" && shadow === undefined)
      throw new Error(
        `journal-sparse-watch: mode ${p.mode} logged no journal shadow summary at close; the owner built no shadow`,
      );
    world.assertHealthy("journal-sparse-watch");
    for (const k of ["state", "record"] as const) counters[`missed.${k}`] = missed[k];
    if (shadow) for (const k of SHADOW_KEYS) counters[`shadow.${k}`] = shadow[k] ?? 0;
    return {
      units: p.samples,
      counters,
      info: {
        params: { ...p, followUpMs },
        latencyMs: {
          state: summarize(world.latencies.state),
          record: summarize(world.latencies.record),
        },
        shadow,
        startup,
        problems: world.problems.slice(0, 20),
      },
    };
  },
};
