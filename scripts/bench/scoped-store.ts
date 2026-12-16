// A large store for the scope-aware store scenarios: many mailboxes across a few scopes, one of which
// is the session's own, built through the store API of the tree under test. Not a scenario itself
// (it sits beside the scenarios directory, which run.ts lists).
import { mkdirSync, utimesSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { Counters } from "./counters.ts";
import { importFrom } from "./load-tree.ts";

export const OWN_SCOPE = "bench-own";
const SCOPES = 8; // the own scope and seven others
const OWN_MAILBOXES = 12;
const TOTAL_MAILBOXES = 500;
/** The store size of a smoke run (ctx.smoke): every scope still holds a few mailboxes. */
export const SMOKE_MAILBOXES = 40;
const HOUR_MS = 3_600_000;
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Counts the entries every readdir returns, as `direntsListed`: the cost of listing a big root. */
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

/** `totalMailboxes` shrinks the store for a smoke run; the own scope keeps its 12. */
export async function buildLargeStore(
  tree: string,
  tmpDir: string,
  totalMailboxes = TOTAL_MAILBOXES,
) {
  const imp = (p: string) => importFrom(tree, `packages/pelegate/src/${p}`);
  const [store, kinds, schema, clock] = await Promise.all([
    imp("store/mailbox.ts"),
    imp("kinds/registry.ts"),
    imp("settings/schema.ts"),
    imp("adapters/node-clock.ts"),
  ]);
  const real = clock.createNodeClock();
  // Timers are captured so a scenario fires poll ticks itself; now() is the real time. Each
  // session (store plus watcher) can have a clock of its own, so its ticks fire separately.
  const newClock = () => {
    const timers: { fn: () => void; ms: number; live: boolean }[] = [];
    const manual = {
      ...real,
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
    return { manual, tick };
  };
  const shared = newClock();
  const storeWith = (clockToUse: unknown) =>
    new store.FileMailboxStore({
      mailboxRoot: join(tmpDir, "mailboxes"),
      peersRoot: join(tmpDir, "peers"),
      locksDir: join(tmpDir, "locks"),
      scopeIndexPath: join(tmpDir, "mailbox-scope-index.json"), // ignored by a tree that predates it
      kinds: kinds.KINDS,
      settings: () => schema.DEFAULTS,
      clock: clockToUse,
    });
  const makeStore = () => storeWith(shared.manual);
  /** A session of its own: a store with its own clock, and the function that fires its poll tick. */
  const makeSession = () => {
    const own = newClock();
    return { store: storeWith(own.manual), tick: own.tick };
  };
  const setup = makeStore();
  const kindDirectories = [
    ...new Set((kinds.KINDS as any[]).map((k) => k.storage.directory)),
  ] as string[];
  const T0 = Date.now();
  let n = 0;
  const others = SCOPES - 1;
  for (let s = 0; s < SCOPES; s++) {
    const scopeId = s === 0 ? OWN_SCOPE : `bench-scope-${s}`;
    const count =
      s === 0
        ? OWN_MAILBOXES
        : Math.floor((totalMailboxes - OWN_MAILBOXES) / others) +
          (s <= (totalMailboxes - OWN_MAILBOXES) % others ? 1 : 0);
    for (let i = 0; i < count; i++, n++) {
      const label = `agent-${i}`;
      const box = setup.locate(scopeId, label);
      setup.writeState(box, {
        version: 1,
        runId: uuid(100000 + n),
        ownerSessionId: `${scopeId}-owner`,
        scopeId,
        label,
        piSessionId: `pi-${n}`,
        definition: "scout",
        cwd: "/work",
        depth: 1,
        lifecycle: "settled",
        updatedAt: T0,
      });
      for (const d of kindDirectories) mkdirSync(join(box, d), { recursive: true });
    }
  }
  // A store nobody has touched for an hour: its root's mtime is old enough to be trusted.
  const old = new Date(T0 - HOUR_MS);
  utimesSync(join(tmpDir, "mailboxes"), old, old);
  /** Creates one more mailbox, as another session spawning an agent would. */
  let extra = 0;
  const addMailbox = (scopeId: string): void => {
    const label = `spawned-${extra++}`;
    const box = setup.locate(scopeId, label);
    setup.writeState(box, {
      version: 1,
      runId: uuid(500000 + extra),
      ownerSessionId: `${scopeId}-owner`,
      scopeId,
      label,
      piSessionId: `pi-spawned-${extra}`,
      definition: "scout",
      cwd: "/work",
      depth: 1,
      lifecycle: "running",
      updatedAt: T0,
    });
    for (const d of kindDirectories) mkdirSync(join(box, d), { recursive: true });
  };
  return { makeStore, makeSession, addMailbox, tick: shared.tick, mailboxes: n };
}
