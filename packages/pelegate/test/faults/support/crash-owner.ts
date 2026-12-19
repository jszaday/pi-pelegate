// Crash helpers for the faults stream: an owner process that dies without a goodbye.
//
// A graceful `stopOwner` rolls back launches in flight and flushes the coalescing buffer; a
// crash does neither. `CrashableOwner` builds a Delegation whose store and hc calls stop working
// the instant `crash()` is called (the store throws, hc calls never answer), so the dead
// process can write nothing and the fresh owner is the only one acting. `crashSide` does the same
// for a whole `OwnerSide`: its background pieces stop, but the notice buffer is not flushed.

import type { HcBackend, HcRunParams, HcTerminal } from "../../../src/ports/hc.ts";
import type { MailboxStore } from "../../../src/ports/store.ts";
import type { Delegation } from "../../../src/services/delegation.ts";
import type { LifecycleWorld, OwnerSide } from "../../support/lifecycle-world.ts";

/** What the doomed owner's `terminal.run` does. */
export type RunFate =
  /** Works as usual. */
  | "normal"
  /** The call never reaches hc: the process dies before the request is sent. */
  | "never-sent"
  /** hc creates the terminal but the reply is lost: the process dies with the call in flight. */
  | "reply-lost";

const NEVER = (): Promise<never> => new Promise<never>(() => undefined);

export class CrashableOwner {
  readonly delegation: Delegation;
  /** Set it before the delegate call whose `terminal.run` should be cut off. */
  runFate: RunFate = "normal";
  /** Every `terminal.run` the doomed process attempted. */
  readonly runs: HcRunParams[] = [];
  dead = false;
  readonly #hc: HcBackend;
  readonly #store: MailboxStore;

  constructor(world: LifecycleWorld) {
    const realHc = world.w.hc;
    const realStore = world.w.store;
    this.#store = new Proxy(realStore, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (this.dead) throw new Error("owner process crashed");
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as unknown as MailboxStore;
    this.#hc = new Proxy(realHc, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        if (prop === "subscribe" || prop === "close") return value.bind(target);
        return (...args: unknown[]) => {
          if (this.dead) return NEVER();
          if (prop === "run") return this.#run(realHc, args[0] as HcRunParams, args[1]);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as unknown as HcBackend;
    // `delegationFor` reads the world's store and hc when it builds; swap them for that call only.
    const savedStore = world.w.store;
    const savedHc = world.w.hc;
    (world.w as { store: unknown }).store = this.#store;
    (world.w as { hc: unknown }).hc = this.#hc;
    try {
      this.delegation = world.delegationFor(world.w.identity, world.w.settings);
    } finally {
      (world.w as { store: unknown }).store = savedStore;
      (world.w as { hc: unknown }).hc = savedHc;
    }
  }

  #run(real: HcBackend, params: HcRunParams, signal: unknown): Promise<HcTerminal> {
    this.runs.push(params);
    if (this.runFate === "never-sent") {
      this.dead = true;
      return NEVER();
    }
    if (this.runFate === "reply-lost") {
      void real.run(params, signal as AbortSignal | undefined).then(() => {
        this.dead = true;
      });
      return NEVER();
    }
    return real.run(params, signal as AbortSignal | undefined);
  }

  /** The process dies now: nothing it does from here on reaches the store or hc. */
  crash(): void {
    this.dead = true;
  }
}

/**
 * Kills a whole owner side the way a crash does: background work stops and the delegation is
 * disposed, but the coalescer is not stopped, so a notice held in its window is lost.
 */
export async function crashSide(side: OwnerSide): Promise<void> {
  side.delegation.dispose();
  await side.reconcile.stop();
  await side.messaging.stop();
  await side.status.stop();
}
