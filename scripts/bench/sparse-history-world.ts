// A real owner session over a large historical tree in which only a few mailboxes change (issue
// #275, docs/design-mailbox-journal.md sections 3 and 12.9): the shape the change journal is for.
// Not a scenario itself; scenarios/journal-sparse-poll.ts and scenarios/journal-sparse-watch.ts
// drive it.
//
// The owner is built by the tree's own composition code, unchanged: `buildStores` and `OwnerSide`
// from runtime/owner-side.ts, with the process journal from store/journal-notifier.ts, started with
// `OwnerSide.start` as the pi and Claude Code owner roots start it. So the store's watch and poll,
// the owner watcher and the status tracker's reload are measured as they
// ship. `mode` is the owner's discovery: by default the tree's own (scan before the change
// journal, the `journal.mode` default while that setting existed, journal once scan mode was
// removed in #320); a mode the tree has but does not default to is the `journal.mode` setting
// handed to that code, and one it lacks skips the run.
//
// The tree: `idle` finished (exited) agents of the owner's own scope, each with `records` retained
// records, all delivered and marked processed, written straight to disk an hour old (and
// `foreignIdle` more in other scopes); plus `active` running agents with hc terminals. The active
// agents are other processes: they write through a store of their own, with a journal of their own
// (a second series, as a child process has), and the first `unannounced` of them through a store
// with no journal at all, standing in for an older build (journal mode's alerts must count those
// as unannounced). Their writes, and every timer of
// their journal, run inside `excluded`, so the counters hold the owner's work only.
//
// Parameters: JSON in PELEGATE_BENCH_SPARSE (run.ts passes the environment to its children), over
// the scenario's defaults. Settings are the shipped defaults (`DEFAULTS`, so the poll backs off as
// it does in a session) with `journal.mode` set on a tree that has it; the watch scenario also moves the fallback poll
// out of its window (see there). The workload's own timing (tick, warm-up, write intervals) is
// fixed here in milliseconds, not taken from the tree's settings, so a base and a head whose
// settings differ still run the same workload over the same owner time.
import fs, { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { countDirents, type Counters } from "./counters.ts";
import { importFrom } from "./load-tree.ts";
import { countReadKinds } from "./read-kinds.ts";

export interface SparseParams {
  /**
   * The owner's discovery mode: `scan` or `journal`. Undefined (the default) runs the tree's own;
   * the world's `p` holds the mode resolved. A tree runs a mode only if it has it: scan until #320
   * removed it, journal from #255 (as the `journal.mode` setting until #320).
   */
  mode?: string;
  /** Finished agents of the owner's own scope (the history the walk pays for today). */
  idle: number;
  /** Finished agents of other owners' scopes in the same data root. */
  foreignIdle: number;
  /** Retained records per finished agent, all delivered and marked processed. */
  records: number;
  /** Running agents that write during the window. */
  active: number;
  /** How many of the active agents write without a journal (an older build); at most `active`. */
  unannounced: number;
  /** Seed of the write offsets, so a run is repeatable. */
  seed: number;
  // Poll scenario (fake clock):
  /** Owner time measured, in ms of the fake clock. */
  windowMs: number;
  /** Length of one owner tick (the unit); default the shipped `mailbox.watchFallbackPollMs`. */
  tickMs: number;
  /**
   * Owner time between start and the window, with the writes already running; default the shipped
   * `mailbox.watchFallbackPollMaxMs`.
   */
  warmupMs: number;
  /** Interval of an active agent's state write; default the shipped `ui.presentationMinIntervalMs`. */
  stateEveryMs: number;
  /** Interval of an active agent's owner message (a record the owner watcher delivers). */
  messageEveryMs: number;
  /**
   * Quiet owner time after the window within which a write must be discovered, or it counts as
   * missed; default (undefined) the scenario's bound from the tree's settings: a backed-off poll
   * (mailbox.watchFallbackPollMaxMs), the coalescing windows and two notice grace windows.
   */
  settleMs?: number;
  // Watch scenario (real clock):
  /** Writes measured, alternating state writes and owner messages over the active agents. */
  samples: number;
  /** Longest real wait for one write to be discovered before it counts as missed (`info.missed`). */
  timeoutMs: number;
  /**
   * Testing seams of journal-sparse-watch, to force a late timer on any platform: override
   * `ui.statusReloadCoalesceMs`, and block the event loop for this long after each state write returns
   * (before its timeout starts), as a loaded host stalls it. Both default to off.
   */
  statusReloadMs?: number;
  stallMs?: number;
}

const DEFAULTS: SparseParams = {
  idle: 128,
  foreignIdle: 0,
  records: 8,
  active: 2,
  unannounced: 0,
  seed: 1,
  // Journal mode's reconcile scan runs at its start (counted as startup) and then every
  // journal.reconcileMs (60 s), so a window that is not a whole multiple of journal.reconcileMs
  // would hold a phase-dependent share of it: the poll scenario refuses such a window in that mode,
  // and its default settle adds one journal.reconcileMs in it, so a write found only by a reconcile
  // scan is found within the settle whatever its phase (#281). The default is one interval at the
  // shipped settings, so it runs on every tree (it was 30 s while scan was the default mode, until
  // #331); give the same windowMs for every tree compared.
  windowMs: 60_000,
  // The shipped values of mailbox.watchFallbackPollMs, mailbox.watchFallbackPollMaxMs and
  // ui.presentationMinIntervalMs when the scenario was written, fixed so the workload does not move
  // with a tree's settings.
  tickMs: 1_000,
  warmupMs: 10_000,
  stateEveryMs: 2_000,
  messageEveryMs: 10_000,
  samples: 8,
  timeoutMs: 5_000,
};
const SMOKE: Partial<SparseParams> = {
  idle: 4,
  records: 2,
  active: 1,
  messageEveryMs: 3_000,
  samples: 2,
};

export const PARAMS_ENV = "PELEGATE_BENCH_SPARSE";

/** The scenario defaults (or the smoke size), overridden by JSON in PELEGATE_BENCH_SPARSE. */
export function sparseParams(smoke: boolean | undefined): SparseParams {
  const raw = process.env[PARAMS_ENV];
  let given: Partial<SparseParams> = {};
  if (raw !== undefined && raw !== "") {
    try {
      given = JSON.parse(raw) as Partial<SparseParams>;
    } catch (error) {
      throw new Error(
        `${PARAMS_ENV} is not JSON (${(error as Error).message}); pass an object such as {"mode":"journal","idle":1024}.`,
      );
    }
  }
  const p = { ...DEFAULTS, ...(smoke ? SMOKE : {}), ...given };
  for (const key of ["idle", "foreignIdle", "records", "active", "unannounced", "samples"] as const)
    if (!Number.isInteger(p[key]) || p[key] < 0)
      throw new Error(
        `${PARAMS_ENV}: ${key} must be a whole number >= 0, got ${JSON.stringify(p[key])}; give a count such as 0 or 8, or leave ${key} out for its default.`,
      );
  for (const key of [
    "windowMs",
    "messageEveryMs",
    "timeoutMs",
    "tickMs",
    "stateEveryMs",
  ] as const) {
    const v = p[key];
    if (!(typeof v === "number" && Number.isFinite(v) && v > 0))
      throw new Error(
        `${PARAMS_ENV}: ${key} must be a number of milliseconds above 0, got ${JSON.stringify(v)} (a step of 0 would schedule writes or ticks without end). Give a positive number, or leave ${key} out for its default.`,
      );
  }
  if (
    p.settleMs !== undefined &&
    !(typeof p.settleMs === "number" && Number.isFinite(p.settleMs) && p.settleMs >= 0)
  )
    throw new Error(
      `${PARAMS_ENV}: settleMs must be a number of milliseconds >= 0, got ${JSON.stringify(p.settleMs)}; give one, or leave settleMs out for the scenario's bound.`,
    );
  if (!(typeof p.warmupMs === "number" && Number.isFinite(p.warmupMs) && p.warmupMs >= 0))
    throw new Error(
      `${PARAMS_ENV}: warmupMs must be a number of milliseconds >= 0, got ${JSON.stringify(p.warmupMs)}; give one, or leave warmupMs out for its default.`,
    );
  for (const key of ["statusReloadMs", "stallMs"] as const)
    if (
      p[key] !== undefined &&
      !(typeof p[key] === "number" && Number.isFinite(p[key]) && p[key]! >= 0)
    )
      throw new Error(
        `${PARAMS_ENV}: ${key} must be a number of milliseconds >= 0, got ${JSON.stringify(p[key])}; give one, or leave ${key} out.`,
      );
  if (p.active < 1) throw new Error(`${PARAMS_ENV}: active must be at least 1, or nothing changes`);
  if (p.unannounced > p.active)
    throw new Error(`${PARAMS_ENV}: unannounced (${p.unannounced}) exceeds active (${p.active})`);
  return p;
}

const HOUR_MS = 3_600_000;
/**
 * The longest `followedUp` waits for the owner's follow-up to one write before it fails the run.
 * It is a bound on a hang, not a pace: the wait ends when the follow-up does.
 */
const FOLLOW_UP_CEILING_MS = 30_000;

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const OWNER = "bench-owner";
const HOST = { ok: true as const, hostId: "bench-host", hostname: "bench" };

/** Deterministic offsets in [0, 1): mulberry32. */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The nearest-rank percentile of `sorted` (ascending); undefined when empty. */
export function percentile(sorted: readonly number[], q: number): number | undefined {
  if (sorted.length === 0) return undefined;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

export interface LatencySummary {
  n: number;
  p50?: number;
  p90?: number;
  p99?: number;
  max?: number;
}
export function summarize(values: readonly number[]): LatencySummary {
  const sorted = [...values].sort((a, b) => a - b);
  const round = (v: number | undefined) =>
    v === undefined ? undefined : Math.round(v * 1000) / 1000;
  return {
    n: sorted.length,
    p50: round(percentile(sorted, 0.5)),
    p90: round(percentile(sorted, 0.9)),
    p99: round(percentile(sorted, 0.99)),
    max: round(sorted.at(-1)),
  };
}

/**
 * Install after installCounters(). Adds `read.*`, `direntsListed`, and `metaOps` (stat, lstat,
 * readdir, open, readFile, exists, access: the metadata calls of design section 3). With
 * `stubWatch`, fs.watch returns a watcher that never fires (counted as `watch`), as on a network
 * file system where inotify sees no remote change: the fallback poll is then the only detector.
 */
export function instrument(counters: Counters, stubWatch: boolean): void {
  for (const name of [
    "statSync",
    "lstatSync",
    "readdirSync",
    "openSync",
    "readFileSync",
    "existsSync",
    "accessSync",
  ]) {
    const original = (fs as any)[name] as (...a: unknown[]) => unknown;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      counters.add("metaOps");
      return original.apply(this, args);
    };
    Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
    (fs as any)[name] = wrapped;
  }
  if (stubWatch) {
    (fs as any).watch = () => {
      counters.add("watch");
      const stub: any = { on: () => stub, close() {}, ref: () => stub, unref: () => stub };
      return stub;
    };
  }
  countDirents(counters);
  countReadKinds(counters);
  syncBuiltinESMExports();
}

/** Counters of the owner alone: deltas of work done inside `excluded` are subtracted. */
export class OwnerMeter {
  readonly #source: Counters;
  readonly #excluded: Record<string, number> = {};
  #depth = 0;
  excludedMs = 0;
  constructor(source: Counters) {
    this.#source = source;
  }
  #add(before: Record<string, number>, started: number): void {
    this.excludedMs += performance.now() - started;
    for (const [k, v] of Object.entries(this.#source.snapshot())) {
      const d = v - (before[k] ?? 0);
      if (d !== 0) this.#excluded[k] = (this.#excluded[k] ?? 0) + d;
    }
  }
  /** Runs `fn` as work of another process: its fs calls and wall time are not the owner's. */
  excludedSync<T>(fn: () => T): T {
    if (this.#depth > 0) return fn();
    this.#depth++;
    const before = this.#source.snapshot();
    const started = performance.now();
    try {
      return fn();
    } finally {
      this.#depth--;
      this.#add(before, started);
    }
  }
  /**
   * The async form of `excludedSync`. It subtracts every counter that moves between its start and
   * the end of the await, whoever moved it: an owner continuation that ran during the await would be
   * dropped from the owner's counters too. That is correct here only because what it wraps (an
   * uncontended append and the journal flush, on the bench's own store) does no real asynchronous
   * I/O, so no owner callback can run inside it; wrapping anything that waits on real I/O or a timer
   * would undercount the owner.
   */
  async excluded<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#depth > 0) return fn();
    this.#depth++;
    const before = this.#source.snapshot();
    const started = performance.now();
    try {
      return await fn();
    } finally {
      this.#depth--;
      this.#add(before, started);
    }
  }
  /** A mark to measure from: the counters now and what was excluded so far. */
  mark(): {
    counters: Record<string, number>;
    excluded: Record<string, number>;
    ms: number;
  } {
    return {
      counters: this.#source.snapshot(),
      excluded: { ...this.#excluded },
      ms: this.excludedMs,
    };
  }
  /** The owner's counters since `from`. */
  since(from: ReturnType<OwnerMeter["mark"]>): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(this.#source.snapshot())) {
      const d = v - (from.counters[k] ?? 0) - ((this.#excluded[k] ?? 0) - (from.excluded[k] ?? 0));
      if (d !== 0) out[k] = d;
    }
    return out;
  }
}

/**
 * Tracks the pending timers of one delay on a clock (the owner's status reload window): a timer is
 * recognised by its delay alone, which only the status reload uses today; an owner timer added
 * with the same delay would be counted too. It wakes
 * the waiters registered with `until` whenever one is set, fires or is cancelled.
 */
class PendingTimers {
  pending = 0;
  readonly #waiters = new Set<() => void>();
  readonly delayMs: number;
  constructor(delayMs: number) {
    this.delayMs = delayMs;
  }
  /** The clock with `setTimeout` calls of this delay tracked; its other members are untouched. */
  observe(clock: any): any {
    return {
      ...clock,
      setTimeout: (fn: () => void, ms: number) => {
        if (ms !== this.delayMs) return clock.setTimeout(fn, ms);
        this.pending += 1;
        let live = true;
        const end = (): void => {
          if (!live) return;
          live = false;
          this.pending -= 1;
          this.wake();
        };
        const handle = clock.setTimeout(() => {
          try {
            fn();
          } finally {
            end();
          }
        }, ms);
        return {
          cancel: () => {
            handle.cancel();
            end();
          },
        };
      },
    };
  }
  /** Re-checks the waiters; call it when anything they wait on may have changed. */
  wake(): void {
    for (const w of this.#waiters) w();
  }
  /** Resolves once `ready()` holds; rejects with `describe()` after `ceilingMs`. */
  until(ready: () => boolean, ceilingMs: number, describe: () => string): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = (): void => {
        if (!ready()) return;
        this.#waiters.delete(check);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.#waiters.delete(check);
        reject(new Error(describe()));
      }, ceilingMs);
      this.#waiters.add(check);
      check();
    });
  }
}

/** A clock whose timer callbacks run as another process's work (see `OwnerMeter.excludedSync`). */
function excludedClock(clock: any, meter: OwnerMeter): any {
  const wrap = (fn: () => void) => (): void => meter.excludedSync(fn);
  return {
    now: () => clock.now(),
    setTimeout: (fn: () => void, ms: number) => clock.setTimeout(wrap(fn), ms),
    setInterval: (fn: () => void, ms: number) => clock.setInterval(wrap(fn), ms),
    sleep: (ms: number, signal?: AbortSignal) => clock.sleep(ms, signal),
  };
}

/**
 * The text of the n-th owner message, by which the discovery hook knows it. Bracketed so no
 * message's marker is part of another's (`sparse-message-1` is a prefix of `sparse-message-10`).
 */
export function messageMarker(n: number): string {
  return `[sparse-message-${n}]`;
}

/** Removes from `waiting` every message whose marker `content` mentions, and returns them. */
export function takeMentioned<T>(content: string, waiting: Map<string, T>): T[] {
  const found: T[] = [];
  for (const [marker, w] of waiting)
    if (content.includes(marker)) {
      waiting.delete(marker);
      found.push(w);
    }
  return found;
}

/**
 * Removes from `waits` (one agent's state writes, oldest first) every write the status view now
 * shows: a write counts as shown once the view shows its usage or a higher one, because the view
 * keeps the last write, so a write superseded before it was shown is discovered with the later one.
 */
export function takeShown<T extends { usage: number }>(shown: number, waits: T[]): T[] {
  const taken: T[] = [];
  while (waits.length > 0 && waits[0]!.usage <= shown) taken.push(waits.shift()!);
  return taken;
}

export interface ActiveAgent {
  label: string;
  runId: string;
  mailbox: string;
  requestId: string;
  piSessionId: string;
  announced: boolean;
  /** Last usage.input written; a state write bumps it and the status view shows it. */
  usage: number;
}

export type WriteKind = "state" | "record";

export interface SparseWorld {
  /** The parameters, with `mode` resolved for this tree. */
  p: SparseParams & { mode: string };
  settings: any;
  clock: any;
  meter: OwnerMeter;
  active: ActiveAgent[];
  /** Whether the tree has the change journal (store/journal-notifier.ts). */
  hasJournal: boolean;
  /** Starts the owner (`OwnerSide.start`); returns once its start has run. */
  start(): Promise<void>;
  /**
   * One write by an active agent, as another process. Returns its time on `now()`, a promise that
   * resolves when the owner discovers this write (or never; race it with a timeout), and
   * `abandon`, which stops waiting for it: a write given up as missed is then never counted as
   * discovered by a later discovery.
   */
  write(
    agent: ActiveAgent,
    kind: WriteKind,
  ): Promise<{
    at: number;
    found: Promise<void>;
    abandon(): void;
    /**
     * Resolves when the owner has finished its own follow-up to this write (real clock only): a
     * record's processed mark has been saved, a state write has been shown, and in both cases
     * the status reload they arm has run, so no reload timer is pending. It rejects, naming what
     * never finished, after `FOLLOW_UP_CEILING_MS`; it is neither a find nor a miss.
     */
    followedUp(): Promise<void>;
  }>;
  /** Resolves once the owner has no status reload pending (real clock only); fails like `followedUp`. */
  quiet(): Promise<void>;
  /** Discovery so far: latency per write kind, and writes still waiting. */
  latencies: Record<WriteKind, number[]>;
  pendingOf(kind: WriteKind): number;
  /** Stops the owner and the writers. */
  stop(): Promise<void>;
  /**
   * The owner's journal alerts' counters in journal mode (#281); undefined in scan mode,
   * or on a tree without them.
   */
  journalAlerts(): Record<string, number> | undefined;
  /** Warnings and errors the owner logged, and alerts it raised. */
  problems: string[];
  /**
   * Throws when the owner raised an alert (other than one `allowed` matches) or logged an error:
   * the run did not measure a healthy owner.
   */
  assertHealthy(scenario: string, allowed?: RegExp): void;
}

/** Writes the finished agents straight to disk, an hour old, as a long session leaves them. */
function writeHistory(
  m: { naming: any; kinds: any },
  store: any,
  root: string,
  o: {
    count: number;
    scope: (n: number) => string;
    records: number;
    now: number;
    first: number;
  },
): void {
  const old = new Date(o.now - HOUR_MS);
  const def = (name: string) => (m.kinds.KINDS as any[]).find((k) => k.name === name).storage;
  const dirs = [...new Set((m.kinds.KINDS as any[]).map((k) => k.storage.directory))] as string[];
  for (let i = 0; i < o.count; i++) {
    const n = o.first + i;
    const scopeId = o.scope(n);
    const owner = scopeId;
    const label = `done-${n}`;
    const box = store.locate(scopeId, label);
    const runId = uuid(100_000 + n);
    const requestId = uuid(200_000 + n);
    const piSessionId = `pi-done-${n}`;
    const base = { version: 1, runId, ownerSessionId: owner, scopeId, label };
    mkdirSync(box, { recursive: true, mode: 0o700 });
    for (const d of dirs) mkdirSync(join(box, d), { mode: 0o700 });
    const processed: Record<"owner" | "child", string[]> = { owner: [], child: [] };
    const seqs = new Map<string, number>();
    const put = (kind: string, record: Record<string, unknown>, side: "owner" | "child") => {
      const storage = def(kind);
      const seq = (seqs.get(storage.directory) ?? 0) + 1;
      seqs.set(storage.directory, seq);
      const id = record.id as string;
      writeFileSync(
        join(box, storage.directory, m.naming.recordFileName(storage.prefix, seq, id)),
        JSON.stringify({ ...base, createdAt: o.now - HOUR_MS + seq, ...record }),
        { mode: 0o600 },
      );
      processed[side].push(id);
    };
    for (let r = 0; r < o.records; r++) {
      const id = uuid(1_000_000 + n * 1000 + r);
      if (r === 0) put("request", { id, kind: "request", text: `task ${n}` }, "child");
      else if (r === o.records - 1)
        put(
          "result",
          {
            id,
            kind: "result",
            requestId,
            piSessionId,
            outcome: "completed",
            text: `done ${n}`,
            completedAt: o.now - HOUR_MS + r,
          },
          "owner",
        );
      else if (r % 2 === 1)
        put("steer", { id, kind: "steer", requestId, text: `steer ${r}` }, "child");
      else
        put(
          "ownerMessage",
          { id, kind: "ownerMessage", requestId, piSessionId, text: `note ${r}` },
          "owner",
        );
    }
    for (const side of ["owner", "child"] as const)
      if (processed[side].length > 0)
        writeFileSync(
          join(box, `processed-${side}.json`),
          JSON.stringify({ version: 1, ids: processed[side] }),
          { mode: 0o600 },
        );
    writeFileSync(
      join(box, "state.json"),
      JSON.stringify({
        ...base,
        piSessionId,
        definition: "scout",
        cwd: "/work",
        depth: 1,
        lifecycle: "exited",
        ...(o.records > 0 ? { completedRequestId: requestId } : {}),
        coreId: "bench-core",
        lastActivityAt: o.now - HOUR_MS,
        updatedAt: o.now - HOUR_MS,
      }),
      { mode: 0o600 },
    );
    const files = fs.readdirSync(box, { recursive: true }) as string[];
    for (const f of files) utimesSync(join(box, f), old, old);
    utimesSync(box, old, old);
  }
  utimesSync(root, old, old);
}

/**
 * Builds the tree and the owner. `fakeClock`: the poll scenario's deterministic clock (time moves
 * only when the scenario advances it); otherwise the real clock. `settingsPatch` is applied over
 * the shipped defaults, before `journal.mode` on a tree that has it, and is given the mode
 * resolved for this tree.
 */
export async function openSparseWorld(
  ctx: { tree: string; counters: Counters; tmpDir: string },
  p: SparseParams,
  options: { fakeClock: boolean; settingsPatch?: (s: any, mode: string) => void },
): Promise<SparseWorld | { skipped: string }> {
  const imp = (rel: string) => importFrom(ctx.tree, rel);
  const src = "packages/pelegate/src";
  const support = "packages/pelegate/test/support";
  let m: any;
  try {
    const [ownerSide, schema, kinds, naming, nodeClock, labels, fakeHc, fakeClock, fakeIds, value] =
      await Promise.all([
        imp(`${src}/runtime/owner-side.ts`),
        imp(`${src}/settings/schema.ts`),
        imp(`${src}/kinds/registry.ts`),
        imp(`${src}/kinds/naming.ts`),
        imp(`${src}/adapters/node-clock.ts`),
        imp(`${src}/services/shared/hc-labels.ts`),
        imp(`${support}/fake-hc.ts`),
        imp(`${support}/fake-clock.ts`),
        imp(`${support}/fake-ids.ts`),
        import("typebox/value"),
      ]);
    m = { ownerSide, schema, kinds, naming, nodeClock, labels, fakeHc, fakeClock, fakeIds, value };
  } catch (error) {
    return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
  }
  const notifierFile = join(ctx.tree, `${src}/store/journal-notifier.ts`);
  const hasJournal = fs.existsSync(notifierFile);
  // Every tree with the journal had the journal.mode setting until #320 removed it with scan mode,
  // so a tree with the journal and no such setting discovers by the journal alone.
  const modeField = m.schema.FIELD_BY_KEY.get("journal.mode");
  const mode: string =
    p.mode ??
    (!hasJournal ? "scan" : (modeField?.default ?? m.schema.DEFAULTS.journal?.mode ?? "journal"));
  if (!hasJournal && mode !== "scan")
    return { skipped: `journal.mode ${mode} needs the change journal, which this tree lacks` };
  if (hasJournal && modeField === undefined && mode !== "journal")
    return {
      skipped: `this tree discovers by the journal only (scan mode and journal.mode were removed in #320), so it has no mode ${JSON.stringify(mode)}`,
    };
  if (modeField !== undefined && !m.value.Value.Check(modeField.schema, mode))
    return { skipped: `this tree's journal.mode does not accept ${JSON.stringify(mode)}` };
  const params = { ...p, mode };
  const journalMod = hasJournal ? await imp(`${src}/store/journal-notifier.ts`) : undefined;

  const settings = structuredClone(m.schema.DEFAULTS);
  options.settingsPatch?.(settings, mode);
  if (modeField !== undefined) settings.journal.mode = mode;
  const now0 = Date.now();
  const baseClock = options.fakeClock
    ? new m.fakeClock.FakeClock(now0)
    : m.nodeClock.createNodeClock();
  // On the real clock the owner's status reload timers are observed, to know when a write's
  // follow-up is over (`followedUp`); the writers' clock is not.
  const reloads = new PendingTimers(settings.ui.statusReloadCoalesceMs);
  const clock = options.fakeClock ? baseClock : reloads.observe(baseClock);
  const meter = new OwnerMeter(ctx.counters);
  const writerClock = excludedClock(baseClock, meter);
  const dataRoot = join(ctx.tmpDir, "data");
  const agentDir = join(ctx.tmpDir, "agent");
  mkdirSync(agentDir, { recursive: true });
  const problems: string[] = [];
  const logger = {
    debug() {},
    info() {},
    warn(message: string) {
      problems.push(`warn: ${message}`);
    },
    error(message: string) {
      problems.push(`error: ${message}`);
    },
  };
  const journal = (sessionId: string, schedule?: (fn: () => void) => void, at = clock) =>
    journalMod?.createProcessJournal({
      dataRoot,
      settings: () => settings,
      clock: at,
      logger,
      host: () => HOST,
      runId: () => crypto.randomUUID(),
      pid: process.pid,
      sessionId,
      version: "bench",
      ...(schedule ? { schedule } : {}),
    });

  // The owner, built as the owner roots build it.
  const ids = new m.fakeIds.FakeIds();
  const identity = {
    role: "owner",
    sessionId: OWNER,
    scopeId: OWNER,
    cwd: "/work",
    agentDir,
    dataRoot,
    depth: 0,
  };
  const common = {
    clock,
    ids,
    logger,
    trace: { emit() {} },
    settings,
    identity,
    pelegateVersion: "bench",
  };
  const ownerJournal = journal(OWNER);
  const stores = m.ownerSide.buildStores({
    dataRoot,
    agentDir,
    scopeId: OWNER,
    settings: () => settings,
    clock,
    ids,
    logger,
    ...(ownerJournal ? { journal: ownerJournal } : {}),
  });

  // The history, and the active agents' writers (other processes: their own stores and journal).
  const writerJournal = journal("bench-children", () => undefined, writerClock);
  const writerStore = (announce: boolean) =>
    new (stores.store.constructor as any)({
      mailboxRoot: join(dataRoot, "mailboxes"),
      peersRoot: join(dataRoot, "peers"),
      locksDir: join(dataRoot, "locks"),
      kinds: m.kinds.KINDS,
      settings: () => settings,
      clock: writerClock,
      ...(announce && writerJournal ? { notices: writerJournal.notices } : {}),
    });
  const announcing = writerStore(true);
  const silent = writerStore(false);
  mkdirSync(join(dataRoot, "mailboxes"), { recursive: true, mode: 0o700 });
  writeHistory(m, silent, join(dataRoot, "mailboxes"), {
    count: p.idle,
    scope: () => OWNER,
    records: p.records,
    now: clock.now(),
    first: 0,
  });
  writeHistory(m, silent, join(dataRoot, "mailboxes"), {
    count: p.foreignIdle,
    scope: (n) => `bench-foreign-${n % 7}`,
    records: p.records,
    now: clock.now(),
    first: p.idle,
  });
  const hc = new m.fakeHc.FakeHc({ now: () => clock.now(), coreId: "bench-core" });
  const active: ActiveAgent[] = [];
  for (let i = 0; i < p.active; i++) {
    const label = `live-${i}`;
    const runId = uuid(500_000 + i);
    const requestId = uuid(600_000 + i);
    const piSessionId = `pi-live-${i}`;
    const writer = i < p.unannounced ? silent : announcing;
    const mailbox = writer.locate(OWNER, label);
    const base = { version: 1, runId, ownerSessionId: OWNER, scopeId: OWNER, label };
    await meter.excluded(async () => {
      writer.claim(mailbox)();
      await writer.append(mailbox, "request", {
        ...base,
        id: requestId,
        createdAt: clock.now(),
        kind: "request",
        text: `bench task ${i}`,
      });
      await writer.markProcessed(mailbox, "child", requestId);
    });
    await hc.run({
      argv: ["pi"],
      cwd: "/work",
      env: {},
      labels: m.labels.agentLabels({ runId, ownerSessionId: OWNER, scopeId: OWNER, label }),
      outlive_parent: true,
      no_notify: true,
    });
    active.push({
      label,
      runId,
      mailbox,
      requestId,
      piSessionId,
      announced: writer === announcing,
      usage: 0,
    });
  }
  const stateOf = (a: ActiveAgent) => ({
    version: 1,
    runId: a.runId,
    ownerSessionId: OWNER,
    scopeId: OWNER,
    label: a.label,
    coreId: "bench-core",
    piSessionId: a.piSessionId,
    definition: "scout",
    cwd: "/work",
    depth: 1,
    lifecycle: "running",
    activeRequestId: a.requestId,
    usage: { input: a.usage, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    lastActivityAt: clock.now(),
    updatedAt: clock.now(),
  });
  for (const a of active)
    meter.excludedSync(() => {
      (a.announced ? announcing : silent).writeState(a.mailbox, stateOf(a));
      writerJournal?.notices.flush();
    });

  const notifier = {
    deliver: (_n: unknown, onDelivered?: () => void) => onDelivered?.(),
    alert: (text: string) => problems.push(`alert: ${text}`),
  };
  const side = new m.ownerSide.OwnerSide({
    common,
    hc,
    stores,
    notifier,
    catalog: {},
    deps: { host: {}, env: {}, claudeMainPath: "/nonexistent" },
    ownerModel: () => undefined,
    retention: false,
  });

  // Discovery: the owner watcher hands a record to the owner's notices (the coalescer, before any
  // window), and the status view shows a state write's usage.
  const now = options.fakeClock ? () => clock.now() : () => performance.now();
  const latencies: Record<WriteKind, number[]> = { state: [], record: [] };
  interface Waiting {
    at: number;
    found: () => void;
  }
  const waitingRecords = new Map<string, Waiting>();
  const waitingStates = new Map<string, (Waiting & { usage: number })[]>();
  const waiting = (): { at: number; found: Promise<void>; entry: Waiting } => {
    const at = now();
    let resolve!: () => void;
    const found = new Promise<void>((r) => (resolve = r));
    return { at, found, entry: { at, found: resolve } };
  };
  const deliver = side.coalescer.deliver.bind(side.coalescer);
  side.coalescer.deliver = (notice: { content: string }, ...rest: unknown[]) => {
    for (const w of takeMentioned(notice.content, waitingRecords)) {
      latencies.record.push(now() - w.at);
      w.found();
    }
    return deliver(notice, ...rest);
  };
  side.status.onChange(() => {
    for (const [label, waits] of waitingStates) {
      const shown = side.status.status(label)?.usage?.input;
      if (shown === undefined) continue;
      for (const w of takeShown(shown, waits)) {
        latencies.state.push(now() - w.at);
        w.found();
      }
    }
    reloads.wake();
  });
  // The owner saves a processed mark and then re-reads the status (owner-side's `onMarked`).
  // TODO(#334): in journal mode the tracker's own journal batches call this too, so a record's
  // follow-up can end before its mark is saved; count the mark itself.
  let marks = 0;
  const noteMailboxChange = side.status.noteMailboxChange.bind(side.status);
  side.status.noteMailboxChange = (...args: unknown[]) => {
    marks += 1;
    noteMailboxChange(...args);
    reloads.wake();
  };
  // The reload timers are observed on the real clock only; on the fake clock nothing would end a wait.
  const realClockOnly = (what: string): Promise<never> | undefined =>
    options.fakeClock
      ? Promise.reject(new Error(`sparse-history-world: ${what} needs the real clock`))
      : undefined;
  const followUp = (agent: ActiveAgent, kind: WriteKind, ready: () => boolean) => () =>
    realClockOnly("followedUp") ??
    reloads.until(
      () => ready() && reloads.pending === 0,
      FOLLOW_UP_CEILING_MS,
      () =>
        `sparse-history-world: the owner did not finish its follow-up to a ${kind} write by ${agent.label} within ${FOLLOW_UP_CEILING_MS} ms (${ready() ? `the status reload window of ${settings.ui.statusReloadCoalesceMs} ms never ended` : kind === "record" ? "no processed mark was saved" : "the status view never showed the write"}); the run cannot tell a late discovery from a missed one. Check that the owner is running and its status reload and notice windows (ui.statusReloadCoalesceMs, mailbox.noticeCoalesceMs) are not stuck, then rerun.`,
    );

  let messages = 0;
  const abort = new AbortController();
  return {
    p: params,
    settings,
    clock,
    meter,
    active,
    hasJournal,
    problems,
    latencies,
    quiet: () =>
      realClockOnly("quiet") ??
      reloads.until(
        () => reloads.pending === 0,
        FOLLOW_UP_CEILING_MS,
        () =>
          `sparse-history-world: the owner still had a status reload pending ${FOLLOW_UP_CEILING_MS} ms after it started (ui.statusReloadCoalesceMs ${settings.ui.statusReloadCoalesceMs} ms); the run cannot start from a quiet owner. Check that the owner is running and its status reload is not stuck, then rerun.`,
      ),
    async start() {
      await side.start(abort.signal);
      // On the real clock, let the reconcile scheduler's start scan (a zero-delay timer armed by
      // the start) run before the caller waits for a quiet owner: since #365 the status tracker
      // takes that scan as its full read at once and arms no status reload that `quiet` would
      // wait on, so without this the start scan could run after the first measured write and
      // show it early. Timers of one delay fire in the order they were set.
      if (!options.fakeClock) await new Promise<void>((resolve) => setTimeout(resolve, 0));
      // Every generated agent must be one the owner recognises as its own, or the run measures
      // a tree the owner partly skips (an unreadable state is not walked like a finished agent).
      const seen = side.status.all().length;
      if (seen !== p.idle + p.active)
        throw new Error(
          `sparse-history-world: the owner's status shows ${seen} agents, not the ${p.idle + p.active} generated (${p.idle} finished, ${p.active} active); the generated tree is not what a session leaves. Problems logged: ${problems.slice(0, 3).join(" | ") || "none"}`,
        );
    },
    async write(a, kind) {
      const writer = a.announced ? announcing : silent;
      if (kind === "state") {
        a.usage += 1;
        meter.excludedSync(() => {
          writer.writeState(a.mailbox, stateOf(a));
          writerJournal?.notices.flush();
        });
        const w = waiting();
        const entry = { ...w.entry, usage: a.usage };
        const waits = waitingStates.get(a.label) ?? [];
        waits.push(entry);
        waitingStates.set(a.label, waits);
        const abandon = () => {
          const i = waits.indexOf(entry);
          if (i >= 0) waits.splice(i, 1);
        };
        const usage = a.usage;
        return {
          at: w.at,
          found: w.found,
          abandon,
          followedUp: followUp(
            a,
            kind,
            () => (side.status.status(a.label)?.usage?.input ?? -1) >= usage,
          ),
        };
      }
      const marker = messageMarker(++messages);
      await meter.excluded(async () => {
        await writer.append(a.mailbox, "ownerMessage", {
          version: 1,
          id: uuid(700_000 + messages),
          runId: a.runId,
          ownerSessionId: OWNER,
          scopeId: OWNER,
          label: a.label,
          createdAt: clock.now(),
          kind: "ownerMessage",
          requestId: a.requestId,
          piSessionId: a.piSessionId,
          text: marker,
        });
        writerJournal?.notices.flush();
      });
      const w = waiting();
      waitingRecords.set(marker, w.entry);
      const marksBefore = marks;
      return {
        at: w.at,
        found: w.found,
        abandon: () => waitingRecords.delete(marker),
        followedUp: followUp(a, kind, () => marks > marksBefore),
      };
    },
    assertHealthy(scenario, allowed) {
      const bad = problems.filter(
        (l) => /^(alert|error):/.test(l) && !(allowed?.test(l) === true && l.startsWith("alert:")),
      );
      if (bad.length > 0)
        throw new Error(
          `${scenario}: the owner raised ${bad.length} alerts or errors, so the run did not measure a healthy owner: ${bad.slice(0, 3).join(" | ")}`,
        );
    },
    journalAlerts() {
      const alerts = side.journalAlerts;
      return alerts === undefined ? undefined : { ...alerts.stats() };
    },
    pendingOf: (kind) =>
      kind === "record"
        ? waitingRecords.size
        : [...waitingStates.values()].reduce((s, l) => s + l.length, 0),
    async stop() {
      abort.abort();
      await side.stopServices();
      await side.coalescer.stop();
      meter.excludedSync(() => writerJournal?.close());
      ownerJournal?.close();
    },
  };
}
