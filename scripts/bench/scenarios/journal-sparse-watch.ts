// Sparse activity over a large historical tree, discovered through fs.watch (issue #275): the local
// file system case, where a write wakes the owner's watchers at once. The companion of
// journal-sparse-poll (the network file system case, poll only); the world is the same
// (sparse-history-world.ts), here on the real clock with real fs.watch.
//
// Unit of work: one write by an active agent, alternating a state write and an owner message over
// the active agents, `samples` of them. After each write the scenario waits until the owner has
// discovered it, or for `timeoutMs`: a write not discovered within `timeoutMs` of its return
// counts in `info.missed` (not discovered in time, not "never discovered") and is no longer waited
// for. Then it waits for the owner's own follow-up to finish: the notice coalescing window
// (mailbox.noticeCoalesceMs, after which the owner marks the message processed) and the status
// reload (ui.statusReloadCoalesceMs), plus a margin (`followUpMs`).
//
// The counters cover one contiguous span, from the first write to the end of the last follow-up
// (about `samples` x (discovery + `followUpMs`), plus any timeouts), divided by the writes. In scan
// mode that is the event-driven walk per write at this tree size. Work paced by time rather than
// by writes is counted as the share of it that falls in the span: in shadow mode the shadow's
// journal reads (every journal.noticeGraceMs) and its stats (every journal.registryRefreshMs), so
// the shadow row is the event-driven walk plus a time-paced share of the shadow's reads, not the
// shadow's cost per write. The shadow's cost per tick comes from journal-sparse-poll. In journal
// mode the owner has no file-system watch to wake it (#310): it discovers a write at its next
// follower poll (mailbox.watchFallbackPollMs), so that poll keeps its shipped interval there, the
// follow-up adds one poll interval, and the span counts those polls (#281).
//
// `info.latencyMs` is write-to-discovery latency in real milliseconds over the discovered writes
// only (`n` per kind; no wall time is reported: the span is mostly waiting), measured from the
// write's return (the record or state is durable) to the owner watcher handing the message to the
// owner's notices, or the status view showing the state's usage or a higher one (the view keeps
// the last write, so a lost state notice would show as latency, not as a miss). The counters are
// not deterministic: fs.watch may deliver one change as one event or several, so they can differ
// by a call or so per write between runs.
//
// In scan and shadow mode the fallback poll is moved out of the window (watchFallbackPollMs and
// its maximum set to an hour), as idle-watch does, so the counters do not depend on how long the
// window took: the poll's own cost is what journal-sparse-poll measures. The journal shadow keeps its shipped intervals;
// its comparisons may still be pending at close (`info.shadow.pending`) because the grace window is
// real time here, so the shadow's agreement counters are journal-sparse-poll's to report.
// Parameters: PELEGATE_BENCH_SPARSE.
import type { Counters } from "../counters.ts";
import { instrument, openSparseWorld, sparseParams, summarize } from "../sparse-history-world.ts";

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
    const readsNotices = p.mode === "journal";
    const world = await openSparseWorld(ctx, p, {
      fakeClock: false,
      settingsPatch: (s) => {
        if (readsNotices) return; // the follower poll is journal mode's detector
        s.mailbox.watchFallbackPollMs = POLL_OUT_OF_WINDOW_MS;
        s.mailbox.watchFallbackPollMaxMs = POLL_OUT_OF_WINDOW_MS;
      },
    });
    if ("skipped" in world) return world;
    if (p.samples < 1) throw new Error("journal-sparse-watch: samples must be at least 1");
    const { settings, meter } = world;
    // The owner's follow-up after a write: the notice coalescing and status reload windows, and in
    // journal mode the follower poll that names the mailbox before either starts.
    const followUpMs =
      Math.max(settings.mailbox.noticeCoalesceMs, settings.ui.statusReloadCoalesceMs) +
      (readsNotices ? settings.mailbox.watchFallbackPollMs : 0) +
      MARGIN_MS;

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
      const { found, abandon } = await world.write(agent, kind);
      // This write alone: one still undiscovered at its timeout is missed once, and a write missed
      // earlier does not hold up or count against the later ones.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const discovered = await Promise.race([
        found.then(() => true),
        new Promise<false>((r) => (timer = setTimeout(() => r(false), p.timeoutMs))),
      ]);
      clearTimeout(timer);
      if (!discovered) {
        missed[kind] += 1;
        abandon();
      }
      await sleep(followUpMs);
    }
    const counters = meter.since(mark);
    const shadow = await world.stop();

    if (p.mode === "shadow" && shadow === undefined)
      throw new Error(
        `journal-sparse-watch: mode ${p.mode} logged no journal shadow summary at close; the owner built no shadow`,
      );
    world.assertHealthy("journal-sparse-watch");
    return {
      units: p.samples,
      counters,
      info: {
        params: { ...p, followUpMs },
        latencyMs: {
          state: summarize(world.latencies.state),
          record: summarize(world.latencies.record),
        },
        missed,
        shadow,
        startup,
        problems: world.problems.slice(0, 20),
      },
    };
  },
};
