// The real Clock on Node timers. Timers are unref'd so a pending pelegate timer never keeps a pi
// process alive after the session ends.

import type { Clock, TimerHandle } from "../ports/runtime.ts";

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

export function createNodeClock(): Clock {
  return {
    now: () => Date.now(),
    setTimeout(fn, delayMs): TimerHandle {
      const t = setTimeout(fn, delayMs);
      t.unref();
      return { cancel: () => clearTimeout(t) };
    },
    setInterval(fn, intervalMs): TimerHandle {
      const t = setInterval(fn, intervalMs);
      t.unref();
      return { cancel: () => clearInterval(t) };
    },
    // A zero delay is a yield, not a wait: setTimeout(0) is clamped to about 1 ms, which a loop that yields thousands of times (the retention pass) pays in full, so yield one macrotask turn with setImmediate. Pending I/O callbacks still get a turn before it resolves.
    sleep(delayMs, signal) {
      return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(abortReason(signal));
          return;
        }
        if (delayMs === 0) {
          const onYieldAbort = () => {
            clearImmediate(i);
            reject(abortReason(signal!));
          };
          const i = setImmediate(() => {
            signal?.removeEventListener("abort", onYieldAbort);
            resolve();
          });
          signal?.addEventListener("abort", onYieldAbort, { once: true });
          return;
        }
        const onAbort = () => {
          clearTimeout(t);
          reject(abortReason(signal!));
        };
        const t = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, delayMs);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}
