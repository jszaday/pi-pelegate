// Deterministic Clock for tests: time moves only when the test advances it, and due timers fire
// in due-time order (ties in scheduling order). No real sleeps.

import type { Clock, TimerHandle } from "../../src/ports/runtime.ts";

interface Timer {
  id: number;
  due: number;
  fn: () => void;
  /** Present for intervals. */
  every?: number;
}

export class FakeClock implements Clock {
  #now: number;
  #nextId = 1;
  #timers: Timer[] = [];

  constructor(start = 0) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  setTimeout(fn: () => void, delayMs: number): TimerHandle {
    return this.#schedule(fn, delayMs);
  }

  setInterval(fn: () => void, intervalMs: number): TimerHandle {
    if (!(intervalMs > 0))
      throw new Error(`FakeClock.setInterval needs a positive interval, got ${intervalMs}`);
    return this.#schedule(fn, intervalMs, intervalMs);
  }

  sleep(delayMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const reason = () =>
        signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
      if (signal?.aborted) {
        reject(reason());
        return;
      }
      const onAbort = () => {
        handle.cancel();
        reject(reason());
      };
      const handle = this.#schedule(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Number of scheduled timers. */
  get pending(): number {
    return this.#timers.length;
  }

  /** Due time of the earliest timer, or undefined. */
  nextDue(): number | undefined {
    return this.#sorted()[0]?.due;
  }

  /**
   * Move time forward by `ms`, firing every timer that falls due on the way, in order. A timer
   * scheduled by a firing callback also fires if it falls due within the window.
   */
  advance(ms: number): void {
    if (!(ms >= 0)) throw new Error(`FakeClock.advance needs a non-negative duration, got ${ms}`);
    const target = this.#now + ms;
    for (let t = this.#takeDue(target); t; t = this.#takeDue(target)) this.#fire(t);
    this.#now = target;
  }

  /**
   * Like `advance`, but lets promise callbacks run after each timer, so code that awaits
   * `sleep` and then schedules more work behaves as with real time.
   */
  async advanceAsync(ms: number): Promise<void> {
    if (!(ms >= 0)) throw new Error(`FakeClock.advance needs a non-negative duration, got ${ms}`);
    const target = this.#now + ms;
    await flush();
    for (let t = this.#takeDue(target); t; t = this.#takeDue(target)) {
      this.#fire(t);
      await flush();
    }
    this.#now = target;
  }

  #schedule(fn: () => void, delayMs: number, every?: number): TimerHandle {
    const timer: Timer = { id: this.#nextId++, due: this.#now + Math.max(0, delayMs), fn, every };
    this.#timers.push(timer);
    return { cancel: () => this.#remove(timer.id) };
  }

  #remove(id: number): void {
    this.#timers = this.#timers.filter((t) => t.id !== id);
  }

  #sorted(): Timer[] {
    return [...this.#timers].sort((a, b) => a.due - b.due || a.id - b.id);
  }

  #takeDue(target: number): Timer | undefined {
    const next = this.#sorted()[0];
    if (!next || next.due > target) return undefined;
    this.#remove(next.id);
    return next;
  }

  #fire(t: Timer): void {
    this.#now = t.due;
    if (t.every !== undefined) this.#timers.push({ ...t, due: t.due + t.every });
    t.fn();
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
