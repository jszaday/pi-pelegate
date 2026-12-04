// Reload safety (amendment R1): every watcher, timer and subscription callback a service creates
// goes through its LifecycleGuard. After `dispose` (session_shutdown, before /reload rebuilds) a
// stale callback does nothing, and a callback's own failure is logged instead of escaping as an
// unhandled rejection or an uncaught exception.

import type { Clock, Logger, TimerHandle, Unsubscribe } from "../../ports/runtime.ts";

const NOOP_TIMER: TimerHandle = { cancel() {} };

export class LifecycleGuard {
  readonly #name: string;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #abort = new AbortController();
  readonly #timers = new Set<TimerHandle>();
  readonly #owned: Unsubscribe[] = [];
  #disposed = false;

  constructor(name: string, clock: Clock, logger: Logger) {
    this.#name = name;
    this.#clock = clock;
    this.#logger = logger;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  /** Aborts on dispose; pass it to every abortable operation the service starts. */
  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  /**
   * Wraps `fn`: a no-op after dispose, and a throw or rejection is logged with the guard's name
   * instead of propagating.
   */
  callback<A extends unknown[]>(fn: (...args: A) => unknown): (...args: A) => void {
    return (...args: A) => {
      if (this.#disposed) return;
      try {
        const result = fn(...args);
        if (result instanceof Promise) result.catch((error: unknown) => this.#report(error));
      } catch (error) {
        this.#report(error);
      }
    };
  }

  /** One-shot timer through the Clock; cancelled on dispose. After dispose nothing is scheduled. */
  setTimeout(fn: () => unknown, delayMs: number): TimerHandle {
    if (this.#disposed) return NOOP_TIMER;
    const guarded = this.callback(fn);
    const handle: TimerHandle = this.#clock.setTimeout(() => {
      this.#timers.delete(handle);
      guarded();
    }, delayMs);
    this.#timers.add(handle);
    return {
      cancel: () => {
        this.#timers.delete(handle);
        handle.cancel();
      },
    };
  }

  /** Repeating timer through the Clock; cancelled on dispose. */
  setInterval(fn: () => unknown, intervalMs: number): TimerHandle {
    if (this.#disposed) return NOOP_TIMER;
    const handle = this.#clock.setInterval(this.callback(fn), intervalMs);
    this.#timers.add(handle);
    return {
      cancel: () => {
        this.#timers.delete(handle);
        handle.cancel();
      },
    };
  }

  /** Registers a cleanup run on dispose (in reverse order); run at once when already disposed. */
  own(unsubscribe: Unsubscribe): void {
    if (this.#disposed) this.#run(unsubscribe);
    else this.#owned.push(unsubscribe);
  }

  /** Idempotent and never throws. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    try {
      this.#abort.abort();
    } catch (error) {
      this.#report(error);
    }
    for (const handle of this.#timers) this.#run(() => handle.cancel());
    this.#timers.clear();
    for (const unsubscribe of this.#owned.splice(0).reverse()) this.#run(unsubscribe);
  }

  #run(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.#report(error);
    }
  }

  #report(error: unknown): void {
    try {
      this.#logger.error(`${this.#name}: callback failed`, {
        guard: this.#name,
        error: error instanceof Error ? error.message : String(error),
      });
    } catch {
      // A broken logger must not turn a guarded failure into an escaping one.
    }
  }
}
