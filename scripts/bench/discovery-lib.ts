// Shared machinery for the discovery-* scenarios: how much work one change-discovery pass costs as the
// store grows (issue #243). Not a scenario itself. A population of M mailboxes (O in the session's own
// scope, the rest in foreign scopes) with R retained records each is written straight to disk (record
// files bypass append, which fsyncs), then one pass is repeated and measured: counters (calls per
// fs function, JSON parses, files read by kind), CPU and wall time. An optional synchronous delay on
// metadata calls stands in for a network file system, and fs.watch is stubbed so the fallback poll is
// the only detector. Parameters come from a JSON `--discovery` argument (child.ts ignores unknown
// arguments); without it the scenario's own defaults apply.
import fs, { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { Counters } from "./counters.ts";
import { importFrom } from "./load-tree.ts";
import { countReadKinds } from "./read-kinds.ts";
import { countDirents } from "./scoped-store.ts";

export const OWN_SCOPE = "bench-own";
export const OWN_OWNER = "bench-own-owner";
const FOREIGN_SCOPES = 7;
const HOUR_MS = 3_600_000;
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export interface DiscoveryParams {
  /** Which variant of the scenario's pass to run. */
  pass?: string;
  mailboxes: number;
  /** Mailboxes in the session's own scope; the rest are spread over seven foreign scopes. */
  own: number;
  /** Retained records per own-scope mailbox. */
  records: number;
  /** Retained records per foreign mailbox (history that a scoped pass should never touch). */
  foreignRecords: number;
  /** Synchronous delay per metadata call (ms), one measured sweep per entry. */
  delays: number[];
  reps: number;
  /** A directory a driver already filled with populate(); the scenario builds its own when absent. */
  root?: string;
}

/** The scenario defaults at full size and at smoke size, overridden by `--discovery JSON`. */
export function params(
  smoke: boolean | undefined,
  full: Partial<DiscoveryParams> = {},
): DiscoveryParams {
  const base: DiscoveryParams = smoke
    ? { mailboxes: 12, own: 4, records: 3, foreignRecords: 3, delays: [0], reps: 2 }
    : { mailboxes: 256, own: 8, records: 50, foreignRecords: 50, delays: [0], reps: 5, ...full };
  const i = process.argv.indexOf("--discovery");
  return i < 0 ? base : { ...base, ...JSON.parse(process.argv[i + 1]!) };
}

export interface Imports {
  store: any;
  kinds: any;
  schema: any;
  clock: any;
  naming: any;
}
export async function loadModules(tree: string): Promise<Imports | { skipped: string }> {
  const imp = (p: string) => importFrom(tree, `packages/pelegate/src/${p}`);
  try {
    const [store, kinds, schema, clock, naming] = await Promise.all([
      imp("store/mailbox.ts"),
      imp("kinds/registry.ts"),
      imp("settings/schema.ts"),
      imp("adapters/node-clock.ts"),
      imp("kinds/naming.ts"),
    ]);
    return { store, kinds, schema, clock, naming };
  } catch (error) {
    return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
  }
}

/** A clock whose timers a scenario fires itself (the poll tick); now() is `now`. */
export function manualClock(real: any, now: () => number) {
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const clock = {
    ...real,
    now,
    setTimeout: (fn: () => void, ms: number) => {
      const timer = { fn, ms, live: true };
      timers.push(timer);
      return {
        cancel() {
          timer.live = false;
        },
      };
    },
  };
  const tick = (): void => {
    const timer = [...timers].reverse().find((t) => t.live && t.ms > 0);
    if (!timer) throw new Error("the poll armed no timer; the watcher did not start");
    timer.live = false;
    timer.fn();
  };
  return { clock, tick };
}

export function makeStore(m: Imports, root: string, clock: unknown, scopeIndex = true) {
  return new m.store.FileMailboxStore({
    mailboxRoot: join(root, "mailboxes"),
    peersRoot: join(root, "peers"),
    locksDir: join(root, "locks"),
    ...(scopeIndex ? { scopeIndexPath: join(root, "mailbox-scope-index.json") } : {}),
    kinds: m.kinds.KINDS,
    settings: () => m.schema.DEFAULTS,
    clock,
  });
}

export interface PopulateOptions {
  mailboxes: number;
  own: number;
  records: number;
  foreignRecords: number;
  ownScope: string;
  ownOwner: string;
  /** The (possibly fake) time of the session reading the store; files are backdated an hour before it. */
  now: number;
  lifecycle?: string;
}

/** Fills `store`'s root; returns the own-scope mailbox paths. State goes through the store API, records are written directly. */
export function populate(m: Imports, store: any, root: string, o: PopulateOptions): string[] {
  const kindDirs = [
    ...new Set((m.kinds.KINDS as any[]).map((k) => k.storage.directory)),
  ] as string[];
  const old = new Date(o.now - HOUR_MS);
  const ownBoxes: string[] = [];
  let seq = 0;
  for (let n = 0; n < o.mailboxes; n++) {
    const isOwn = n < o.own;
    const scopeId = isOwn ? o.ownScope : `bench-scope-${1 + (n % FOREIGN_SCOPES)}`;
    const owner = isOwn ? o.ownOwner : `${scopeId}-owner`;
    const label = `agent-${n}`;
    const box = store.locate(scopeId, label);
    const runId = uuid(100000 + n);
    store.writeState(box, {
      version: 1,
      runId,
      ownerSessionId: owner,
      scopeId,
      label,
      piSessionId: `pi-${n}`,
      definition: "scout",
      cwd: "/work",
      depth: 1,
      lifecycle: o.lifecycle ?? "settled",
      updatedAt: o.now - HOUR_MS,
    });
    for (const d of kindDirs) mkdirSync(join(box, d), { recursive: true });
    const records = isOwn ? o.records : o.foreignRecords;
    for (let r = 0; r < records; r++) {
      const id = uuid(1_000_000 + seq++);
      const record = {
        version: 1,
        id,
        runId,
        ownerSessionId: owner,
        scopeId,
        label,
        createdAt: o.now - HOUR_MS + r,
        kind: "steer",
        requestId: uuid(900000 + n),
        text: `retained steer ${r}`,
      };
      writeFileSync(
        join(box, "to-child", m.naming.recordFileName("steer", r + 1, id)),
        JSON.stringify(record),
      );
    }
    for (const d of [join(box, "state.json"), ...kindDirs.map((d) => join(box, d)), box])
      utimesSync(d, old, old);
    if (isOwn) ownBoxes.push(box);
  }
  utimesSync(join(root, "mailboxes"), old, old);
  return ownBoxes;
}

export interface Instrument {
  setDelay(ms: number): void;
}

/**
 * Install after installCounters(). Adds: a synchronous delay on metadata calls (stat, lstat, readdir,
 * open, and readFile as an open, exists, access), counted as `metaOps`; `jsonParse`; `direntsListed`;
 * read.state / read.record / read.processed; and an fs.watch that watches nothing (counted as `watch`).
 */
export function instrument(counters: Counters): Instrument {
  let delayMs = 0;
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const names = [
    "statSync",
    "lstatSync",
    "readdirSync",
    "openSync",
    "readFileSync",
    "existsSync",
    "accessSync",
  ];
  for (const name of names) {
    const original = (fs as any)[name] as (...a: unknown[]) => unknown;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      counters.add("metaOps");
      if (delayMs > 0) Atomics.wait(gate, 0, 0, delayMs);
      return original.apply(this, args);
    };
    Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
    (fs as any)[name] = wrapped;
  }
  const parse = JSON.parse;
  JSON.parse = function (this: unknown, ...a: Parameters<typeof JSON.parse>) {
    counters.add("jsonParse");
    return parse.apply(this, a);
  } as typeof JSON.parse;
  (fs as any).watch = () => {
    counters.add("watch");
    const stub: any = { on: () => stub, close() {}, ref: () => stub, unref: () => stub };
    return stub;
  };
  countDirents(counters);
  countReadKinds(counters);
  syncBuiltinESMExports();
  return { setDelay: (ms) => (delayMs = ms) };
}

export interface Rep {
  wallMs: number;
  cpuMs: number;
  counters: Record<string, number>;
}

/** Runs `pass` `reps` times; each rep's counter delta, CPU (user + system) and wall time. */
export async function measure(
  counters: Counters,
  reps: number,
  pass: (rep: number) => void | Promise<void>,
  prepare?: (rep: number) => void | Promise<void>,
): Promise<Rep[]> {
  const out: Rep[] = [];
  for (let i = 0; i < reps; i++) {
    await prepare?.(i);
    const before = counters.snapshot();
    const cpu = process.cpuUsage();
    const t0 = performance.now();
    await pass(i);
    const wallMs = performance.now() - t0;
    const used = process.cpuUsage(cpu);
    const delta: Record<string, number> = {};
    for (const [k, v] of Object.entries(counters.snapshot())) {
      const d = v - (before[k] ?? 0);
      if (d !== 0) delta[k] = d;
    }
    out.push({ wallMs, cpuMs: (used.user + used.system) / 1000, counters: delta });
  }
  return out;
}

/**
 * The common scenario tail: for each delay run the pass. Counters in the result are the first sweep's
 * sum; `extra.sweeps` keeps every rep of every sweep.
 */
export async function runSweeps(
  p: DiscoveryParams,
  one: (reps: number) => Promise<Rep[]>,
  inst: Instrument,
) {
  const sweeps: Record<string, Rep[]> = {};
  for (const d of p.delays) {
    inst.setDelay(d);
    sweeps[String(d)] = await one(p.reps);
  }
  inst.setDelay(0);
  const first = sweeps[String(p.delays[0])]!;
  const counters: Record<string, number> = {};
  for (const r of first)
    for (const [k, v] of Object.entries(r.counters)) counters[k] = (counters[k] ?? 0) + v;
  return {
    units: first.length,
    counters,
    wallMs: first.reduce((s, r) => s + r.wallMs, 0),
    extra: { params: p, sweeps },
  };
}

export function scratch(ctx: { tmpDir: string }, p: DiscoveryParams): string {
  return p.root ?? mkdtempSync(join(ctx.tmpDir, "discovery-"));
}
export const removeScratch = (dir: string, p: DiscoveryParams): void => {
  if (p.root === undefined) rmSync(dir, { recursive: true, force: true });
};

/** Builds the population of `p` under `dir` (what a driver does once per grid cell before spawning passes). */
export function buildRoot(m: Imports, dir: string, p: DiscoveryParams, now = Date.now()): void {
  const store = makeStore(m, dir, m.clock.createNodeClock(), false);
  populate(m, store, dir, {
    mailboxes: p.mailboxes,
    own: p.own,
    records: p.records,
    foreignRecords: p.foreignRecords,
    ownScope: OWN_SCOPE,
    ownOwner: OWN_OWNER,
    now,
  });
}

/** Common scenario preamble: modules, instrumentation and the population (built unless a driver gave a root). */
export async function prepare(ctx: {
  tree: string;
  counters: Counters;
  tmpDir: string;
  smoke?: boolean;
}) {
  const p = params(ctx.smoke);
  const m = await loadModules(ctx.tree);
  if ("skipped" in m) return m;
  const inst = instrument(ctx.counters);
  const dir = scratch(ctx, p);
  if (p.root === undefined) buildRoot(m, dir, p);
  return { p, m, inst, dir };
}
