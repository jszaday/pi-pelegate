// Deterministic work counters for the bench suite. Install before any module under test loads: every
// function on node:fs and node:fs/promises is wrapped and counted under its own name (`readFileSync`,
// `openSync`, `promises.readFile`, ...), so a change that swaps one kind of call for another cannot
// hide. The wrappers sit on the module exports (syncBuiltinESMExports makes named imports see them).
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

export interface Counters {
  add(name: string, n?: number): void;
  snapshot(): Record<string, number>;
  reset(): void;
  /** Counts calls of `proto[method]`; returns false when the tree has no such method (the counter stays absent). */
  wrapMethod(proto: object, method: string, counterName: string): boolean;
}

type Fn = (...args: any[]) => any;

/** Own function properties worth counting: not classes (Stats, Dirent, ReadStream, ...) and not internals. */
const isCountable = (name: string, value: unknown): value is Fn =>
  typeof value === "function" && /^[a-z]/.test(name);

export function installCounters(): Counters {
  let counts: Record<string, number> = {};
  const add = (name: string, n = 1): void => {
    counts[name] = (counts[name] ?? 0) + n;
  };
  const wrapAll = (obj: any, prefix: string): void => {
    for (const name of Object.keys(obj)) {
      const original = obj[name];
      if (!isCountable(name, original)) continue;
      const counter = `${prefix}${name}`;
      const wrapped =
        name === "watch"
          ? function (this: unknown, path: unknown, options: unknown, listener?: Fn) {
              add(counter);
              // Count the callbacks too: each one is a wake-up of the code under test.
              const on = (cb?: Fn) =>
                cb === undefined ? undefined : (...a: any[]) => (add("watchEvents"), cb(...a));
              return typeof options === "function"
                ? original.call(this, path, on(options as Fn))
                : original.call(this, path, options, on(listener));
            }
          : function (this: unknown, ...args: any[]) {
              add(counter);
              return original.apply(this, args);
            };
      // Keep properties such as realpathSync.native and util.promisify.custom symbols.
      Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
      obj[name] = wrapped;
    }
  };
  wrapAll(fs, "");
  wrapAll(fs.promises, "promises.");
  syncBuiltinESMExports();
  return {
    add,
    snapshot: () => ({ ...counts }),
    reset: () => {
      counts = {};
    },
    wrapMethod(proto, method, counterName) {
      const original = (proto as any)[method];
      if (typeof original !== "function") return false;
      (proto as any)[method] = function (this: unknown, ...args: any[]) {
        add(counterName);
        return original.apply(this, args);
      };
      return true;
    },
  };
}

/** Counts the entries every readdirSync returns, as `direntsListed`: the cost of listing a big directory. */
export function countDirents(counters: Counters): void {
  const original = fs.readdirSync as (...args: unknown[]) => unknown;
  (fs as unknown as Record<string, unknown>).readdirSync = function (
    this: unknown,
    ...args: unknown[]
  ) {
    const out = original.apply(this, args);
    if (Array.isArray(out)) counters.add("direntsListed", out.length);
    return out;
  };
  syncBuiltinESMExports();
}
