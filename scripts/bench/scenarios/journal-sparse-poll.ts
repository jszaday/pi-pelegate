// Sparse activity over a large historical tree, discovered by the fallback poll alone (issue #275):
// fs.watch watches nothing, as on a network file system where inotify never sees another host's
// write, so every change is found by the owner's poll (design section 3), and time is a fake clock
// that the scenario advances, so the poll's backoff, the status tracker's coalescing and periodic
// scan, the shadow's grace window and the journal's timers run at their shipped intervals and the
// whole run is deterministic. The owner is the tree's own OwnerSide (sparse-history-world.ts).
//
// Unit of work: one owner tick, a fixed slice of owner time (`tickMs`, default the base poll
// interval, mailbox.watchFallbackPollMs). Fixed time rather than one poll firing, so modes whose
// detectors run at different cadences (the walk backing off to watchFallbackPollMaxMs, a journal
// read per notice grace, #255) compare over equal owner time. Counters per tick are the owner's
// file-system calls over the window (every node:fs function by name, `metaOps`, `read.*`,
// `direntsListed`), the active agents' writes and their journal excluded; `shadow.*` are the
// journal shadow's counters at close (shadow mode only), `missed.*` the writes never discovered.
// `info.latencyMs` is write-to-discovery latency in owner (fake-clock) milliseconds: for `record`,
// an owner message until the owner watcher hands it to the owner's notices; for `state`, a state
// write until the status view shows it. `info.startup` is the owner's start, not in the counters.
//
// Each active agent writes its state every `stateEveryMs` and an owner message every
// `messageEveryMs`, at seeded offsets inside the tick. After the window the clock runs on, quiet,
// long enough for every write to be found (a backed-off poll, the coalescing windows) and for the
// shadow to settle its comparisons (two notice grace windows). Parameters: PELEGATE_BENCH_SPARSE.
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

const SHADOW_KEYS = ["matched", "unannounced", "unattributed", "noticeOnly", "gaps", "pending"];

export default {
  name: "journal-sparse-poll",
  unit: "owner tick",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const p = sparseParams(ctx.smoke);
    instrument(ctx.counters, true);
    const world = await openSparseWorld(ctx, p, { fakeClock: true });
    if ("skipped" in world) return world;
    const { settings, clock, meter } = world;
    const tickMs = p.tickMs ?? settings.mailbox.watchFallbackPollMs;
    const warmupMs = p.warmupMs ?? settings.mailbox.watchFallbackPollMaxMs;
    const stateEveryMs = p.stateEveryMs ?? settings.ui.presentationMinIntervalMs;
    const ticks = Math.floor(p.windowMs / tickMs);
    if (ticks < 1) throw new Error(`journal-sparse-poll: windowMs ${p.windowMs} is under one tick`);

    const startMark = meter.mark();
    const startedAt = performance.now();
    await world.start();
    await clock.advanceAsync(warmupMs);
    const startup = { counters: meter.since(startMark), wallMs: performance.now() - startedAt };

    // The writes of the window, at seeded offsets, in time order.
    const rnd = random(p.seed);
    const t0 = clock.now();
    const events: { at: number; agent: ActiveAgent; kind: WriteKind }[] = [];
    for (const agent of world.active) {
      for (const [kind, every] of [
        ["state", stateEveryMs],
        ["record", p.messageEveryMs],
      ] as const) {
        for (let at = t0 + Math.floor(rnd() * every); at < t0 + ticks * tickMs; at += every)
          events.push({ at, agent, kind });
      }
    }
    events.sort((a, b) => a.at - b.at);
    const written: Record<WriteKind, number> = { state: 0, record: 0 };

    const windowMark = meter.mark();
    const windowStarted = performance.now();
    let next = 0;
    for (let tick = 1; tick <= ticks; tick++) {
      const end = t0 + tick * tickMs;
      while (next < events.length && events[next]!.at < end) {
        const e = events[next++]!;
        await clock.advanceAsync(e.at - clock.now());
        await world.write(e.agent, e.kind);
        written[e.kind] += 1;
      }
      await clock.advanceAsync(end - clock.now());
    }
    const counters = meter.since(windowMark);
    const wallMs = performance.now() - windowStarted - (meter.excludedMs - windowMark.ms);

    const settleMs =
      settings.mailbox.watchFallbackPollMaxMs +
      settings.mailbox.noticeCoalesceMs +
      settings.ui.statusReloadCoalesceMs +
      2 * (settings.journal?.noticeGraceMs ?? 0);
    await clock.advanceAsync(settleMs);
    const missed = { state: world.pendingOf("state"), record: world.pendingOf("record") };
    const shadow = await world.stop();

    if (written.state + written.record === 0)
      throw new Error("journal-sparse-poll: the window made no write; raise windowMs");
    if (p.mode !== "scan" && shadow === undefined)
      throw new Error(
        `journal-sparse-poll: mode ${p.mode} logged no journal shadow summary at close; the owner built no shadow, so the scenario measures nothing of the journal`,
      );
    world.assertHealthy("journal-sparse-poll");
    for (const k of ["state", "record"] as const) counters[`missed.${k}`] = missed[k];
    if (shadow) for (const k of SHADOW_KEYS) counters[`shadow.${k}`] = shadow[k] ?? 0;
    return {
      units: ticks,
      counters,
      wallMs,
      info: {
        params: { ...p, tickMs, warmupMs, stateEveryMs },
        written,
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
