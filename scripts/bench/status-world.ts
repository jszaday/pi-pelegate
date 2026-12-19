// A real StatusTrackerService over the real mailbox store on a temporary directory, a fake hc and a fake
// clock, built through the tree's own test support, for the status-cost scenarios. Not a scenario itself.
// Only public entry points of the tracker are used (start, noteMailboxChange, the clock-driven scan),
// so the same scenario runs on a tree before and after a change to how the tracker reads.
import { utimesSync } from "node:fs";
import { join } from "node:path";
import type { Counters } from "./counters.ts";
import { importFrom } from "./load-tree.ts";

const SUPPORT = "packages/pelegate/test/support";
/**
 * `watch: false` hands the tracker a store whose `watchAll` never reports anything and holds no
 * watcher, so on an older tree that still opens a store watch the fake clock's poll ticks do not
 * run: only the tracker's own periodic scan does. Trees since #340 have no `watchAll`, so the
 * option changes nothing there; it stays so a comparison against an older tree stays fair.
 * A tree whose tracker discovers by the change journal alone (#320) is given the world's journal,
 * whose follower nothing polls and whose reconcile scheduler is not started, so it reports nothing
 * with or without `watch`: the reloads are the ones the scenario asks for.
 */
export async function loadStatusWorld(tree: string, options: { watch?: boolean } = {}) {
  const [harness, world, fixtures, tracker, schema] = await Promise.all([
    importFrom(tree, `${SUPPORT}/service-harness.ts`),
    importFrom(tree, `${SUPPORT}/status-world.ts`),
    importFrom(tree, `${SUPPORT}/store-fixtures.ts`),
    importFrom(tree, "packages/pelegate/src/services/status-tracker.ts"),
    importFrom(tree, "packages/pelegate/src/settings/schema.ts"),
  ]);
  const w = harness.serviceWorld({ settings: fixtures.settingsWith() });
  const settings = w.settings as {
    ui: { statusReloadCoalesceMs: number };
    health: { staleScanMs: number };
  };
  const status = new tracker.StatusTrackerService({
    ...w.deps,
    hc: w.hc,
    store:
      options.watch === false
        ? new Proxy(w.store, {
            get: (target, key) => {
              if (key === "watchAll") return () => () => undefined;
              const value = (target as unknown as Record<PropertyKey, unknown>)[key];
              // Private fields need the real instance as `this`.
              return typeof value === "function" ? value.bind(target) : value;
            },
          })
        : w.store,
    sessions: new world.FakeSessions(),
    notifier: w.notifier,
    ...(w.journal === undefined ? {} : { journal: w.journal }),
  });
  return {
    w,
    fixtures,
    launchAgent: world.launchAgent as (
      w: unknown,
      options: Record<string, unknown>,
    ) => Promise<{
      label: string;
      mailbox: string;
      state: Record<string, unknown>;
      requestId?: string;
    }>,
    tracker: status as {
      start(): Promise<void>;
      stop(): Promise<void>;
      noteMailboxChange(mailbox?: string): void;
      all(): unknown[];
    },
    settle: world.settle as () => Promise<void>,
    defaults: schema.DEFAULTS,
    coalesceMs: settings.ui.statusReloadCoalesceMs,
    scanMs: settings.health.staleScanMs,
  };
}

/** Sums the counters and wall time of the measured steps; work between steps (a child's write) is not counted. */
export class Meter {
  readonly counters: Record<string, number> = {};
  wallMs = 0;
  readonly #source: Counters;
  constructor(source: Counters) {
    this.#source = source;
  }

  async step(fn: () => Promise<void>): Promise<void> {
    const before = this.#source.snapshot();
    const started = performance.now();
    await fn();
    this.wallMs += performance.now() - started;
    for (const [name, value] of Object.entries(this.#source.snapshot())) {
      const delta = value - (before[name] ?? 0);
      if (delta !== 0) this.counters[name] = (this.counters[name] ?? 0) + delta;
    }
  }
}

const HOUR_MS = 3_600_000;

/**
 * Backdates each mailbox's state.json to an hour before the fake clock, as an idle child's file is
 * by the time an owner looks. Time here is the world's fake clock (years behind the file system's),
 * so an age taken from the real clock would still lie in the fake clock's future; a tree that
 * caches state files only trusts one whose mtime is old against the clock it reads.
 */
export function ageStates(w: { clock: { now(): number } }, mailboxes: readonly string[]): void {
  const old = new Date(w.clock.now() - HOUR_MS);
  for (const mailbox of mailboxes) utimesSync(join(mailbox, "state.json"), old, old);
}
