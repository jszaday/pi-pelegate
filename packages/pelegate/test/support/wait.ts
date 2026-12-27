export interface WaitForOptions {
  /** What the condition waits for; named in the failure message. */
  what: string;
  /** Hang guard in real ms (default 5000, below the suite's 10 s per-test timeout). Not a timing assertion. */
  hangGuardMs?: number;
  /** Real ms between condition checks (default 5). */
  intervalMs?: number;
}

const DEFAULT_HANG_GUARD_MS = 5000;
const DEFAULT_INTERVAL_MS = 5;

/**
 * Polls `condition` on real time until it is true. Use it to wait for an event or state the test cannot
 * observe directly (a watch callback, a child process, a file); never to assert how long something takes.
 * The hang guard only turns a condition that never becomes true into a clear failure before the test
 * timeout does; use FakeClock (fake-clock.ts) for anything that is about elapsed time.
 */
export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  opts: WaitForOptions,
): Promise<void> {
  const guardMs = opts.hangGuardMs ?? DEFAULT_HANG_GUARD_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const started = performance.now(); // pelegate-real-time: the hang guard is real time by definition
  for (;;) {
    if (await condition()) return;
    if (performance.now() - started >= guardMs) break; // pelegate-real-time: hang guard deadline
    // pelegate-real-time: the poll interval between condition checks
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
  if (await condition()) return;
  throw new Error(
    `waitFor: timed out after ${guardMs} ms waiting for ${opts.what}; ` +
      `${guardMs} ms is a hang guard, not a timing assertion, so the condition most likely never became true. ` +
      `If the host is genuinely slow, raise it with { hangGuardMs } (keep it below the 10 s per-test timeout).`,
  );
}
