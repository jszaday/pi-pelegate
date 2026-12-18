// Sparse activity over a large historical tree, discovered by the fallback poll alone (issue #275):
// fs.watch watches nothing, as on a network file system where inotify never sees another host's
// write, so every change is found by the owner's poll (design section 3), and time is a fake clock
// that the scenario advances, so the poll's backoff, the status tracker's coalescing and periodic
// scan, the shadow's grace window and the journal's timers run at their shipped intervals and the
// whole run repeats, apart from a few extra state reads per run on large trees (at most 6 in
// 1.88 million metadata calls at 1024 idle mailboxes; the cause is not pinned down). The owner is the tree's own OwnerSide (sparse-history-world.ts).
//
// Unit of work: one owner tick, a fixed slice of owner time (`tickMs`, 1000 ms: the shipped base
// poll interval, mailbox.watchFallbackPollMs, fixed so it does not move with a tree's settings).
// Fixed time rather than one poll firing, so scan and shadow mode (the walk backing off to
// watchFallbackPollMaxMs, the shadow's reads per notice grace, journal mode's follower poll and its
// reconcile scan) compare over equal owner time. In journal mode the window must be a whole
// multiple of journal.reconcileMs, so it holds the same share of the reconcile scan whatever its
// phase; the scenario refuses another window in that mode (#281).
//
// Counters per tick are the owner's file-system calls done inside the window (every node:fs
// function by name, `metaOps`, `read.*`, `direntsListed`), the active agents' writes and their
// journal excluded. Totals that are not work per tick sit in `info`, where run.ts does not divide
// or judge them: `info.missed` the writes not discovered by the end of the settle (below; not
// "never discovered"), `info.shadow` the journal shadow's counters at close (shadow mode only).
// `info.latencyMs` is write-to-discovery latency in owner (fake-clock) milliseconds, over the
// discovered writes only (`n` per kind): for `record`, an owner message until the owner watcher
// hands it to the owner's notices; for `state`, a state write until the status view shows its
// usage or a higher one. The status view keeps the last write, so a state write superseded before
// it is shown counts as discovered with the later write's latency, and a lost state notice would
// show as a longer latency, not as a miss. `info.startup` is the owner's start, not in the
// counters.
//
// Each active agent writes its state every `stateEveryMs` and an owner message every
// `messageEveryMs`, at seeded offsets, from the start of the warm-up (`warmupMs`) to the end of the
// window, and the counters are the work done inside the window, whichever write caused it: work of
// a warm-up write that lands in the window is counted, work of a late write that lands after it is
// not. So the window opens on an owner already busy with the writes, not on a backed-off poll, and
// the cost per idle mailbox per tick (the slope against `idle`, the history-proportional figure) is
// nearly independent of the window's length (within 3 percent from 15 s to 120 s). The absolute
// figure per tick does depend on it: every owner message stays in its active mailbox as a retained
// record, so the active mailboxes, and the owner's work on them, grow with elapsed owner time
// (warm-up plus window). Compare runs only at identical `warmupMs`, `windowMs` and write intervals,
// and read history's cost from the slope. A window shorter than `messageEveryMs` holds a message
// from some agents and not others, so its figure depends on the seed. After the window the clock
// runs on, quiet, for the settle: by default mailbox.watchFallbackPollMaxMs +
// mailbox.noticeCoalesceMs + ui.statusReloadCoalesceMs + 2 x journal.noticeGraceMs of owner time,
// long enough for a scan- or shadow-mode owner to find every write (a backed-off poll, the
// coalescing windows) and for the shadow to settle its comparisons (two notice grace windows). That
// settle is not counted; a write still undiscovered at its end is in `info.missed`, and
// `info.pendingAtWindowEnd` holds those undiscovered when the window closed (the owner's backlog
// then). `settleMs` overrides the settle. In journal mode the default settle adds one
// journal.reconcileMs, so a write found only by the reconcile scan (an older build's, `unannounced`)
// is found within it whatever its phase, and with `unannounced` writers the owner's wait before it
// counts a change as unannounced (two journal.registryRefreshMs plus mailbox.watchFallbackPollMs,
// unannouncedWaitMs in services/journal-alerts.ts), so the alert about their writes is due within
// it; `info.alerts` holds the journal alerts' counters there. At the shipped settings that wait
// (61 s) already covers the reconcile interval (60 s), so a run with `unannounced` writers cannot
// tell the reconcile term's absence; the term is kept for settings where it would not. The
// older-version alert is the one alert a run with `unannounced` writers may raise. Parameters:
// PELEGATE_BENCH_SPARSE.
import type { Counters } from "../counters.ts";
import {
  instrument,
  openSparseWorld,
  random,
  sparseParams,
  summarize,
  type ActiveAgent,
  type WriteKind,
} from "../sparse-history-world.ts";

export default {
  name: "journal-sparse-poll",
  unit: "owner tick",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const p = sparseParams(ctx.smoke);
    instrument(ctx.counters, true);
    const world = await openSparseWorld(ctx, p, { fakeClock: true });
    if ("skipped" in world) return world;
    const { settings, clock, meter } = world;
    const { tickMs, warmupMs, stateEveryMs } = p;
    const ticks = Math.floor(p.windowMs / tickMs);
    if (ticks < 1) throw new Error(`journal-sparse-poll: windowMs ${p.windowMs} is under one tick`);
    const readsNotices = p.mode === "journal";
    const reconcileMs: number = settings.journal?.reconcileMs ?? 0;
    if (readsNotices && p.windowMs % reconcileMs !== 0)
      throw new Error(
        `journal-sparse-poll: in ${p.mode} mode windowMs (${p.windowMs}) must be a whole multiple of journal.reconcileMs (${reconcileMs}), or the window holds a phase-dependent share of the reconcile scan; give windowMs ${reconcileMs} (and the same for every mode compared).`,
      );

    const startMark = meter.mark();
    const startedAt = performance.now();
    await world.start();
    const startup = { counters: meter.since(startMark), wallMs: performance.now() - startedAt };

    // The writes of the warm-up and the window, at seeded offsets, in time order. Writing starts
    // with the warm-up, so the window opens on the owner already in the regime the writes keep it
    // in (the poll at its base interval, follow-ups under way) rather than backed off from a quiet
    // start.
    const rnd = random(p.seed);
    const t0 = clock.now();
    const windowStart = t0 + warmupMs;
    const windowEnd = windowStart + ticks * tickMs;
    const events: { at: number; agent: ActiveAgent; kind: WriteKind }[] = [];
    for (const agent of world.active) {
      for (const [kind, every] of [
        ["state", stateEveryMs],
        ["record", p.messageEveryMs],
      ] as const) {
        for (let at = t0 + Math.floor(rnd() * every); at < windowEnd; at += every)
          events.push({ at, agent, kind });
      }
    }
    events.sort((a, b) => a.at - b.at);
    /** Every write made (warm-up and window; the latencies cover them all), and those of the window. */
    const written: Record<WriteKind, number> = { state: 0, record: 0 };
    const inWindow: Record<WriteKind, number> = { state: 0, record: 0 };
    let next = 0;
    const runUntil = async (until: number): Promise<void> => {
      while (next < events.length && events[next]!.at < until) {
        const e = events[next++]!;
        await clock.advanceAsync(e.at - clock.now());
        await world.write(e.agent, e.kind);
        written[e.kind] += 1;
        if (e.at >= windowStart) inWindow[e.kind] += 1;
      }
      await clock.advanceAsync(until - clock.now());
    };

    // The counters are the owner's work done inside the window, whichever write caused it: work
    // of a warm-up write that falls inside is counted, work of a late write that falls after it is
    // not, and with writes on both sides of the window the two balance, so the figure per tick is
    // the owner's steady rate and does not depend on the window's length. (Counting each window
    // write's follow-up to its end instead would add a quiet tail, or stop the writes early, and
    // either way the share of quiet time, with the poll backing off, would shrink as the window
    // grows.)
    await runUntil(windowStart);
    const windowMark = meter.mark();
    const windowStarted = performance.now();
    for (let tick = 1; tick <= ticks; tick++) await runUntil(windowStart + tick * tickMs);
    const counters = meter.since(windowMark);
    const wallMs = performance.now() - windowStarted - (meter.excludedMs - windowMark.ms);
    /** Writes made but not yet discovered when the window closes: the owner's backlog then. */
    const pendingAtWindowEnd = {
      state: world.pendingOf("state"),
      record: world.pendingOf("record"),
    };

    const settleMs =
      p.settleMs ??
      settings.mailbox.watchFallbackPollMaxMs +
        settings.mailbox.noticeCoalesceMs +
        settings.ui.statusReloadCoalesceMs +
        // The shadow's comparisons settle within two grace windows. At the shipped settings the
        // poll's backoff already covers them; the term keeps them covered where it would not.
        2 * (settings.journal?.noticeGraceMs ?? 0) +
        // Journal mode: one reconcile scan, the bound for a write no notice announced, and with
        // unannounced writers the wait before the owner alerts about them.
        (readsNotices
          ? reconcileMs +
            // unannouncedWaitMs in services/journal-alerts.ts, read off this tree's settings.
            (p.unannounced > 0
              ? Math.max(
                  settings.journal?.noticeGraceMs ?? 0,
                  2 * (settings.journal?.registryRefreshMs ?? 0) +
                    settings.mailbox.watchFallbackPollMs,
                )
              : 0)
          : 0);
    await clock.advanceAsync(settleMs);
    const missed = { state: world.pendingOf("state"), record: world.pendingOf("record") };
    const alerts = world.journalAlerts();
    const shadow = await world.stop();

    if (inWindow.state + inWindow.record === 0)
      throw new Error("journal-sparse-poll: the window made no write; raise windowMs");
    if (p.mode === "shadow" && shadow === undefined)
      throw new Error(
        `journal-sparse-poll: mode ${p.mode} logged no journal shadow summary at close; the owner built no shadow, so the scenario measures nothing of the journal`,
      );
    if (readsNotices && alerts === undefined)
      throw new Error(
        `journal-sparse-poll: mode ${p.mode} built no journal alerts; the owner does not read notices, so the scenario measures nothing of the journal`,
      );
    world.assertHealthy(
      "journal-sparse-poll",
      p.unannounced > 0 ? /does not announce its writes/ : undefined,
    );
    return {
      units: ticks,
      counters,
      wallMs,
      info: {
        params: { ...p, settleMs },
        written,
        inWindow,
        latencyMs: {
          state: summarize(world.latencies.state),
          record: summarize(world.latencies.record),
        },
        pendingAtWindowEnd,
        missed,
        shadow,
        alerts,
        startup,
        problems: world.problems.slice(0, 20),
      },
    };
  },
};
