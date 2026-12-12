// The guard behind a FreeHand driver (docs/cli.md, "Ending FreeHand when its driver dies"). The driver
// starts FreeHand detached, in its own process group, so a terminal Ctrl-C reaches only the driver.
// The price: if the driver is SIGKILLed (or crashes), nothing ends FreeHand or the command it runs.
// The guard is a second small process, started once by the driver in its own session so it survives
// the driver, and fed over a pipe only the driver holds the write end of. The driver tells it each
// run's process group (`run`) and when the run ended (`end`). EOF on the pipe means the driver is gone
// by any cause; the guard then ends the group of a run that is still recorded and exits. A clean
// driver exit leaves no recorded run, so the guard just exits.
//
// Identity (docs/prior-art.md, idea 11): the guard signals only a group the driver recorded, and
// proves it first.
// - The driver gives every run a random token in FreeHand's environment (`PELEGATE_FREEHAND_RUN`).
//   While the group leader lives (the leader's pid is the group id: FreeHand is spawned detached),
//   `/proc/<pid>/environ` must contain that token. A different process on that pid (a reused pid)
//   fails the check and nothing is signalled.
// - When the leader has exited but the group still has members, the group id cannot have been given
//   to another process (the kernel does not reuse a pid while a group of that id exists), so the
//   recorded group is still the run's and it is ended. When the group is empty there is nothing to do.
// - Pid reuse is only possible in the gap between a run ending and the driver's `end` message reaching
//   the guard, which is the time the guard takes to read one line; the token check covers it.
// - Only Linux is supported, as for `process-signal.ts`: elsewhere nothing is signalled and the reason
//   is recorded. Pids 0 and 1 and non-integers are refused before anything is read.
// Every action and refusal is written as a line to the guard's stderr, which the driver points at a file
// in the child's mailbox, so the owner or operator can see it.

import { readFileSync } from "node:fs";

/** The environment variable that carries a run's token into FreeHand and its commands. */
export const GUARD_ENV = "PELEGATE_FREEHAND_RUN";

export type GuardMessage = { op: "run"; pid: number; token: string } | { op: "end"; pid: number };

export const encodeGuardMessage = (message: GuardMessage): string => `${JSON.stringify(message)}\n`;

/** Parses one line; undefined for anything that is not a well-formed message. */
export function parseGuardMessage(line: string): GuardMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const m = value as Record<string, unknown>;
  if (typeof m.pid !== "number" || !Number.isInteger(m.pid)) return undefined;
  if (m.op === "end") return { op: "end", pid: m.pid };
  if (m.op === "run" && typeof m.token === "string" && m.token !== "")
    return { op: "run", pid: m.pid, token: m.token };
  return undefined;
}

export interface GuardHost {
  platform: string;
  /** Raw `/proc/<pid>/environ`; throws an error with a `code` when unreadable. */
  readEnviron(pid: number): string;
  /** Signals the process group `pgid`; throws ESRCH when the group is empty. */
  signalGroup(pgid: number, signal: "SIGINT" | "SIGTERM" | "SIGKILL" | 0): void;
  sleep(ms: number): Promise<void>;
  /** One line to the guard's log. */
  record(text: string): void;
}

/** How much of a malformed line the guard echoes in its log. */
const MALFORMED_ECHO_CHARS = 80; // pelegate-protocol: bounds a diagnostic excerpt

/** How often the guard looks whether the group ended during a grace period. */
export const GUARD_POLL_MS = 50; // pelegate-protocol: poll step inside the setting-bounded grace period

export interface GuardOptions {
  /** How long each signal gets before the next, harder one. */
  graceMs: number;
  /** How often the group is checked for having ended during a grace period. */
  pollMs: number;
}

export type GuardOutcome =
  | { pid: number; result: "ended"; signal: "SIGINT" | "SIGTERM" | "SIGKILL" }
  | { pid: number; result: "gone" }
  | { pid: number; result: "refused"; reason: string };

const errorCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;

function groupAlive(host: GuardHost, pgid: number): boolean {
  try {
    host.signalGroup(pgid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

/** Reads recorded messages until EOF, then ends every group still recorded. */
export async function runGuard(
  lines: AsyncIterable<string>,
  host: GuardHost,
  options: GuardOptions,
): Promise<GuardOutcome[]> {
  const active = new Map<number, string>();
  for await (const line of lines) {
    const message = parseGuardMessage(line);
    if (message === undefined) {
      if (line.trim() !== "")
        host.record(
          `guard: ignored a malformed line ${JSON.stringify(line.slice(0, MALFORMED_ECHO_CHARS))}`,
        );
      continue;
    }
    if (message.op === "run") active.set(message.pid, message.token);
    else active.delete(message.pid);
  }
  const outcomes: GuardOutcome[] = [];
  for (const [pid, token] of active) outcomes.push(await endGroup(host, options, pid, token));
  return outcomes;
}

type Proof = { kind: "ok"; basis: string } | { kind: "gone" } | { kind: "refused"; reason: string };

/** Whether the recorded group is still this run's, read fresh: the leader's token, or a live group without a leader. */
function prove(host: GuardHost, pid: number, token: string): Proof {
  try {
    const environ = host.readEnviron(pid);
    if (environ === "")
      return {
        kind: "refused",
        reason: `the environment of pid ${pid} is empty, as for a zombie leader its parent has not reaped (or a kernel thread), so it cannot be proven to be the run's`,
      };
    if (!environ.split("\0").includes(`${GUARD_ENV}=${token}`))
      return {
        kind: "refused",
        reason: `pid ${pid} does not carry this run's token, so it is a reused pid`,
      };
    return { kind: "ok", basis: "its leader carries the run's token" };
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ENOENT" && code !== "ESRCH")
      return {
        kind: "refused",
        reason: `the environment of pid ${pid} could not be read to confirm it (${error instanceof Error ? error.message : String(error)})`,
      };
    // The leader is gone. Members keep the group id reserved, so a live group is still the run's.
    if (!groupAlive(host, pid)) return { kind: "gone" };
    return {
      kind: "ok",
      basis:
        "its leader has exited but the group still has members, which keep the group id reserved",
    };
  }
}

async function endGroup(
  host: GuardHost,
  options: GuardOptions,
  pid: number,
  token: string,
): Promise<GuardOutcome> {
  const refuse = (reason: string, signalled?: string): GuardOutcome => {
    host.record(
      `guard: the driver ended while FreeHand group ${pid} was recorded, but ${reason}, so ${signalled === undefined ? "nothing was signalled" : `no further signal was sent (${signalled} had been sent)`}. Action: if a freehand process of this child is still running, end it by hand.`,
    );
    return { pid, result: "refused", reason };
  };
  if (!Number.isInteger(pid) || pid <= 1) return refuse(`pid ${pid} cannot be a FreeHand run`);
  if (host.platform !== "linux")
    return refuse(`process groups are only verified on Linux, and this is ${host.platform}`);
  const signals = ["SIGINT", "SIGTERM", "SIGKILL"] as const;
  let basis = "";
  for (const [step, signal] of signals.entries()) {
    // The proof is taken again before every escalation, not once: the grace periods are long enough
    // for the leader to end and its pid to be reused, and a signal must never reach a stranger.
    const proof = prove(host, pid, token);
    if (proof.kind === "gone") {
      if (step === 0) return { pid, result: "gone" };
      return { pid, result: "ended", signal: signals[step - 1]! };
    }
    if (proof.kind === "refused")
      return refuse(proof.reason, step === 0 ? undefined : signals[step - 1]);
    basis = proof.basis;
    try {
      host.signalGroup(pid, signal);
    } catch (error) {
      if (errorCode(error) === "ESRCH") return { pid, result: "gone" };
      return refuse(
        `signalling the group failed (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    for (let waited = 0; waited < options.graceMs; waited += options.pollMs) {
      await host.sleep(options.pollMs);
      if (!groupAlive(host, pid)) {
        host.record(
          `guard: the driver ended while FreeHand group ${pid} was running (${basis}); the group ended after ${signal}.`,
        );
        return { pid, result: "ended", signal };
      }
    }
  }
  host.record(
    `guard: the driver ended while FreeHand group ${pid} was running (${basis}); it was still alive after SIGKILL. Action: end it by hand (kill -KILL -- -${pid}).`,
  );
  return { pid, result: "refused", reason: "the group survived SIGKILL" };
}

export const nodeGuardHost = (record: (text: string) => void): GuardHost => ({
  platform: process.platform,
  readEnviron: (pid) => readFileSync(`/proc/${pid}/environ`, "latin1"),
  signalGroup: (pgid, signal) => {
    process.kill(-pgid, signal);
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  record,
});
