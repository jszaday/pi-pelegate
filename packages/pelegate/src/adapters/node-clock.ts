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
    // TODO(#221): sleep(0) is a setTimeout clamped to about 1 ms, so each turn the retention pass takes costs about 1 ms (about 1.2 s per pass at zero latency).
    sleep(delayMs, signal) {
      return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(abortReason(signal));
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
