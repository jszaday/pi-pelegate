export interface WaitForOptions {
  /** What the condition waits for; named in the notice and the failure. A function is read each time. */
  what: string | (() => string);
  /**
   * Gives up after this much real time. Leave it out: a wait that gives up early fails on a busy
   * machine. The default is the runner's `--test-timeout`, counted from the start of the wait, so the
   * test has been cut off before the wait ends. For tests of a wait's own failure, with a condition
   * that can never hold.
   */
  hangGuardMs?: number;
  /** Real ms between the notices of a wait without a hangGuardMs (default 2000). */
  noticeMs?: number;
  /** Where those notices go (default: stderr). */
  notify?: (message: string) => void;
  /** Real ms between condition checks (default 5). */
  intervalMs?: number;
}

const DEFAULT_NOTICE_MS = 2000;
const DEFAULT_INTERVAL_MS = 5;

/**
 * The runner's per-test timeout, from this process's own flags; none without one. A wait that outlived
 * the test would keep the file's process alive for ever, so it ends this long after it started.
 */
export function runnerTimeoutMs(execArgv: readonly string[] = process.execArgv): number {
  const flag = execArgv.filter((arg) => arg.startsWith("--test-timeout=")).at(-1);
  return flag ? Number(flag.slice(flag.indexOf("=") + 1)) : Number.POSITIVE_INFINITY;
}

/**
 * Polls `condition` on real time until it is true. Use it to wait for an event or state the test cannot
 * observe directly (a watch callback, a child process, a file); never to assert how long something takes.
 * It never decides a result by itself: while the condition is false it says, now and then, what it is
 * waiting for, so that a run the test timeout cuts off names it. Use FakeClock (fake-clock.ts) for
 * anything that is about elapsed time.
 */
export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  opts: WaitForOptions,
): Promise<void> {
  const guardMs = opts.hangGuardMs ?? runnerTimeoutMs();
  const noticeMs = opts.noticeMs ?? DEFAULT_NOTICE_MS;
  const notify = opts.notify ?? ((message: string) => void process.stderr.write(`${message}\n`));
  const what = () => (typeof opts.what === "function" ? opts.what() : opts.what);
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const started = performance.now(); // pelegate-real-time: the hang guard is real time by definition
  let nextNotice = noticeMs;
  for (;;) {
    if (await condition()) return;
    const waited = performance.now() - started; // pelegate-real-time: hang guard and notice only
    if (waited >= guardMs) break;
    if (opts.hangGuardMs === undefined && waited >= nextNotice) {
      nextNotice = waited + noticeMs;
      notify(`waitFor: still waiting for ${what()} after ${Math.round(waited)} ms`);
    }
    // pelegate-real-time: the poll interval between condition checks
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
  if (await condition()) return;
  throw new Error(
    `waitFor: timed out after ${guardMs} ms waiting for ${what()}; ` +
      `${guardMs} ms is a hang guard, not a timing assertion, so the condition most likely never became true. ` +
      `If the host is genuinely slow, leave out { hangGuardMs } so that the test timeout decides.`,
  );
}
