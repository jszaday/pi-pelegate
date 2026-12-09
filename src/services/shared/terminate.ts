// The hc stop sequence shared by stop_agent, launch rollback and orphan GC (design section 3,
// spike S4): interrupt, grace, kill, wait for `finished`, remove. It never kills a terminal that
// is not provably the one the caller means: the `pelegate.run` label must still equal the expected
// run id (FM-18/27) and, when given, hc's core id must equal the one recorded at launch (R17).
//
// Draining (design section 4.5, "Background tasks"): `hc kill` hangs the program up, sends TERM
// 0.5 s later and KILL about 1 s after the call (measured, hc 0.x), which is shorter than pi-bg's
// shutdown of a child's tasks (TERM, 3 s grace, then KILL, within about 7 s). When the caller says
// the child holds running tasks (`drainMs`), the sequence first sends SIGTERM to the child's own
// process (pi shuts down gracefully on it, running session_shutdown) and waits for hc to report
// the terminal finished, and only then falls back to the kill above. The pid comes from hc's
// terminal record, re-verified by run label just before; a terminal on another machine (address
// `machine/tN`) is never signalled by pid.

import type { HcBackend, HcTerminal, TerminalId } from "../../ports/hc.ts";
import type { Clock, Logger } from "../../ports/runtime.ts";
import type { Settings } from "../../settings/schema.ts";
import { isAbortError } from "./abort.ts";
import { isHcError, isHcErrorKind } from "./hc-errors.ts";
import { LABEL_RUN } from "./hc-labels.ts";

export interface TerminateDeps {
  hc: Pick<HcBackend, "hello" | "get" | "interrupt" | "kill" | "rm">;
  clock: Clock;
  logger: Logger;
  settings: Pick<Settings, "delegation" | "launch">;
  /** Sends a signal to a local process; absent disables draining. Throws like `process.kill`. */
  signalProcess?: (pid: number, signal: "SIGTERM") => void;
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
   * The program holds work that needs a graceful exit (running pi-bg tasks): send it SIGTERM and
   * wait up to this many ms for the terminal to finish before `terminal.kill`. 0 or absent: no
   * draining.
   */
  drainMs?: number;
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
   * (its tasks got pi-bg's graceful shutdown), false when it was killed instead.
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
        await clock.sleep(settings.delegation.stopGraceMs, signal);
        current = await verify();
      }
    }
    if (current.state === "live" && request.drainMs && request.drainMs > 0) {
      drained = false;
      const pid = current.pid;
      const why =
        deps.signalProcess === undefined
          ? "this build has no way to signal a process"
          : terminal.includes("/")
            ? "the terminal is on another machine"
            : typeof pid !== "number" || pid <= 0
              ? "hc reported no pid for it"
              : undefined;
      if (why !== undefined) {
        warn(
          `Terminal ${terminal} holds background tasks but cannot be shut down gracefully (${why}); it will be killed, so its tasks may be killed without their grace. Stop the tasks in the agent first (resume it and ask it to bg_kill them) if that matters.`,
        );
      } else {
        let sent = false;
        try {
          deps.signalProcess!(pid as number, "SIGTERM");
          sent = true;
          const sentAt = clock.now();
          for (;;) {
            await clock.sleep(settings.launch.statusPollMs, signal);
            const polled = await hc.get(terminal, signal);
            if (polled === undefined) throw new Stop("gone", "");
            if (polled.state === "finished") {
              drained = true;
              current = polled;
              break;
            }
            if (clock.now() - sentAt >= request.drainMs) break;
          }
        } catch (error) {
          if (error instanceof Stop || isAbortError(error) || signal?.aborted) throw error;
          if (isHcErrorKind(error, "not_found")) throw new Stop("gone", "");
          if (isHcError(error)) throw error;
          warn(
            `Could not send SIGTERM to the program of terminal ${terminal} (${errorText(error)}); it will be killed, so its background tasks may be killed without their grace.`,
          );
        }
        if (sent && !drained)
          warn(
            `Terminal ${terminal} was still live ${request.drainMs} ms after SIGTERM, so it is being killed and its background tasks may be killed without their grace. Raise delegation.stopTasksGraceMs if they need longer to exit.`,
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
      const polled = await hc.get(terminal, signal);
      if (polled === undefined) throw new Stop("gone", "");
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
