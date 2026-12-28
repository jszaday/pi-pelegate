// The hc stop sequence shared by stop_agent, launch rollback and orphan GC (design section 3,
// spike S4): interrupt, grace, kill, wait for `finished`, remove. It never kills a terminal that
// is not provably the one the caller means: the `pelegate.run` label must still equal the expected
// run id (FM-18/27) and, when given, hc's core id must equal the one recorded at launch (R17).
//
// Draining (design section 4.5, "Agents holding background tasks"): `hc kill` hangs the program up,
// sends TERM 0.5 s later and KILL about 1 s after the call (measured, hc 0.x), which is shorter
// than pi-bg's shutdown of a child's tasks (TERM, 3 s grace, then KILL, within about 7 s). When
// the caller gives `drainMs`, the sequence first sends SIGTERM to the child's own process (pi shuts
// down gracefully on it, running session_shutdown) and waits for hc to report the terminal
// finished, and only then falls back to the kill above. The pid comes from hc's terminal record,
// re-verified by run label just before, and `signalProcess` must prove the pid is this run's pi
// (an environment check, in the adapter) before it signals; pids 0 and 1, a terminal on another
// machine (address `machine/tN`) and any refusal fall back to the kill with the reason.

import type { HcBackend, HcTerminal, TerminalId } from "../../ports/hc.ts";
import type { Clock, Logger, SignalProcess } from "../../ports/runtime.ts";
import type { Settings } from "../../settings/schema.ts";
import { isAbortError } from "./abort.ts";
import { isHcError, isHcErrorKind } from "./hc-errors.ts";
import { LABEL_RUN } from "./hc-labels.ts";

export interface TerminateDeps {
  hc: Pick<HcBackend, "hello" | "get" | "interrupt" | "kill" | "rm">;
  clock: Clock;
  logger: Logger;
  settings: Pick<Settings, "delegation" | "launch">;
  /** Signals a local process after proving it belongs to the run; absent disables draining. */
  signalProcess?: SignalProcess;
}

export interface TerminateRequest {
  terminal: TerminalId;
  /** The run id the terminal must still carry in its `pelegate.run` label. */
  runId: string;
  /** hc core id recorded at launch; a different current core id refuses the kill. */
  expectedCoreId?: string;
  /** Send `terminal.interrupt` and wait the grace period first. False for launch rollback. */
  interrupt?: boolean;
  /**
   * Give the program a graceful exit (it may hold pi-bg tasks): send it SIGTERM and wait up to
   * this many ms for the terminal to finish before `terminal.kill`. 0 or absent: no draining.
   */
  drainMs?: number;
  /** A Claude Code child, which cannot be resumed and has no pi background tasks. */
  claude?: boolean;
  signal?: AbortSignal;
}

/**
 * - `removed`: the terminal finished and was removed by this call.
 * - `gone`: hc no longer knows the terminal (or it vanished mid-sequence); nothing left to do.
 * - `refused`: identity check failed; nothing was killed.
 * - `unverified`: kill was sent but hc did not report `finished` within
 *   `delegation.stopVerifyTimeoutMs`; the terminal was not removed.
 * - `failed`: an unexpected hc error; see `warnings`.
 * - `aborted`: the signal fired; the sequence stopped where it was.
 */
export type TerminateStatus = "removed" | "gone" | "refused" | "unverified" | "failed" | "aborted";

export interface TerminateResult {
  status: TerminateStatus;
  /** True when `terminal.kill` was sent. */
  killed: boolean;
  /**
   * Set only when draining was attempted: true when the program exited on its own after SIGTERM
   * (pi ran its shutdown), false when it was killed instead.
   */
  drained?: boolean;
  /** Cause and action text for every step that did not go as planned. */
  warnings: string[];
}

/** True when the terminal is certainly no longer running: removed or gone. */
export function isTerminated(result: TerminateResult): boolean {
  return result.status === "removed" || result.status === "gone";
}

class Stop extends Error {
  readonly status: TerminateStatus;
  constructor(status: TerminateStatus, message: string) {
    super(message);
    this.status = status;
  }
}

export async function terminate(
  deps: TerminateDeps,
  request: TerminateRequest,
): Promise<TerminateResult> {
  const { hc, clock, logger, settings } = deps;
  const { terminal, signal } = request;
  const warnings: string[] = [];
  let killed = false;
  let drained: boolean | undefined;
  const warn = (text: string) => {
    warnings.push(text);
    logger.warn(text, { terminal, runId: request.runId });
  };

  /** Re-reads the terminal; throws Stop when it is gone or is not the one we mean. */
  const verify = async (): Promise<HcTerminal> => {
    const current = await hc.get(terminal, signal);
    if (current === undefined) throw new Stop("gone", "");
    const run = current.labels[LABEL_RUN];
    if (run !== request.runId) {
      throw new Stop(
        "refused",
        `Terminal ${terminal} carries ${LABEL_RUN}=${run ?? "(none)"} but run ${request.runId} was expected, so it was left running; it was likely reused or relabelled. Inspect it with hc and remove it by hand if it is yours.`,
      );
    }
    return current;
  };

  /**
   * Waits up to `stopGraceMs` after the interrupt, polling hc every `launch.statusPollMs`, and
   * returns early on a positive signal: the terminal finished, or hc reports its status idle (or
   * done). Measured against hc: an Esc to a working pi moves it to idle and bumps `status_ms` and
   * `turn`; an Esc to an idle pi changes nothing, so idle at a poll is the signal, not a newer
   * timestamp. The window it leaves is a turn starting and not yet reported working within one
   * poll; the stop fences the agent first, so nothing the owner writes can start one. No status
   * (a harness that does not report) keeps the full wait. Identity is re-proved on every poll.
   */
  const grace = async (): Promise<HcTerminal> => {
    const maxMs = settings.delegation.stopGraceMs;
    const startedAt = clock.now();
    for (;;) {
      const left = Math.max(0, maxMs - (clock.now() - startedAt));
      await clock.sleep(Math.min(left, settings.launch.statusPollMs), signal);
      const polled = await verify();
      if (polled.state === "finished") return polled;
      const word = polled.status?.state;
      if (word === "idle" || word === "done") return polled;
      if (clock.now() - startedAt >= maxMs) return polled;
    }
  };

  try {
    if (request.expectedCoreId !== undefined) {
      const hello = await hc.hello(signal);
      if (hello.core.id !== request.expectedCoreId) {
        throw new Stop(
          "refused",
          `Terminal ${terminal} was launched under hc core ${request.expectedCoreId} but the connected core is ${hello.core.id}, so it was left alone. Reconnect to the original core or remove the terminal there.`,
        );
      }
    }
    let current = await verify();
    if (request.interrupt !== false) {
      if (current.state === "live") {
        try {
          await hc.interrupt(terminal, {}, signal);
        } catch (error) {
          if (isHcErrorKind(error, "not_found")) throw new Stop("gone", "");
          if (!isHcErrorKind(error, "finished")) {
            if (isAbortError(error) || signal?.aborted) throw error;
            warn(
              `terminal.interrupt on ${terminal} failed (${errorText(error)}); continuing with kill.`,
            );
          }
        }
        current = await grace();
      }
    }
    // No signaller (a build or test world without one): no draining and nothing to warn about.
    if (
      current.state === "live" &&
      request.drainMs &&
      request.drainMs > 0 &&
      deps.signalProcess !== undefined
    ) {
      drained = false;
      const pid = current.pid;
      let why = terminal.includes("/")
        ? "the terminal is on another machine"
        : typeof pid !== "number" || pid <= 1
          ? `hc reported no usable pid for it (${pid ?? "none"})`
          : undefined;
      if (why === undefined) {
        try {
          const outcome = deps.signalProcess(pid as number, "SIGTERM", request.runId);
          if (!outcome.sent) why = outcome.reason;
        } catch (error) {
          why = `signalling it failed (${errorText(error)})`;
        }
      }
      if (why !== undefined) {
        warn(
          `Terminal ${terminal} cannot be shut down gracefully (${why}); it will be killed, so ` +
            (request.claude
              ? "work it is still running may be cut off. Check what it was changing before you rely on it."
              : "background tasks it holds may be killed without their grace. Resume the agent and have it stop them (bg_kill) first if that matters."),
        );
      } else {
        try {
          const sentAt = clock.now();
          for (;;) {
            await clock.sleep(settings.launch.statusPollMs, signal);
            // Re-proves identity every poll: a terminal relabelled to another run is left alone.
            const polled = await verify();
            if (polled.state === "finished") {
              drained = true;
              current = polled;
              break;
            }
            if (clock.now() - sentAt >= request.drainMs) break;
          }
        } catch (error) {
          if (isHcErrorKind(error, "not_found")) throw new Stop("gone", "");
          throw error;
        }
        if (!drained)
          warn(
            `Terminal ${terminal} was still live ${request.drainMs} ms after SIGTERM, so it is being killed and ${request.claude ? "work it is still running may be cut off" : "its background tasks may be killed without their grace"}. Raise delegation.stopTasksGraceMs if it needs longer to exit.`,
          );
      }
    }
    if (current.state === "live") {
      try {
        await hc.kill(terminal, signal);
        killed = true;
      } catch (error) {
        if (isHcErrorKind(error, "not_found")) throw new Stop("gone", "");
        throw error;
      }
    }
    // Wait for `finished`: rm errors with kind `live` until then.
    const startedAt = clock.now();
    for (;;) {
      const polled = await verify();
      if (polled.state === "finished") break;
      if (clock.now() - startedAt >= settings.delegation.stopVerifyTimeoutMs) {
        throw new Stop(
          "unverified",
          `Terminal ${terminal} was still live ${settings.delegation.stopVerifyTimeoutMs} ms after kill, so it was not removed. Check it with hc and retry stop_agent, or raise delegation.stopVerifyTimeoutMs.`,
        );
      }
      await clock.sleep(settings.launch.statusPollMs, signal);
    }
    try {
      await hc.rm(terminal, signal);
    } catch (error) {
      if (isHcErrorKind(error, "not_found")) throw new Stop("gone", "");
      throw error;
    }
    return { status: "removed", killed, warnings, ...(drained !== undefined ? { drained } : {}) };
  } catch (error) {
    if (error instanceof Stop) {
      if (error.message) warn(error.message);
      return {
        status: error.status,
        killed,
        warnings,
        ...(drained !== undefined ? { drained } : {}),
      };
    }
    if (isAbortError(error) || signal?.aborted) {
      warn(`Stopping terminal ${terminal} was aborted; it may still be running.`);
      return { status: "aborted", killed, warnings };
    }
    if (isHcError(error)) {
      warn(
        `hc ${error.method ?? "request"} for terminal ${terminal} failed (${error.kind}: ${error.message}); retry stop_agent once hc is reachable.`,
      );
      return { status: "failed", killed, warnings };
    }
    throw error;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
