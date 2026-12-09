// `SignalProcess` on Linux: sends a signal to a child's pi only after proving the pid is that run's
// process (design section 4.5, "Agents holding background tasks").
//
// Decisions:
// - hc's pid is a claim, not proof: a wrapper command that does not exec, a core in another pid
//   namespace or a reused pid would all name a different process. The proof is the process's own
//   initial environment, `/proc/<pid>/environ`, which must contain `PELEGATE_RUN_ID=<run id>`
//   (the owner sets it per run, launch.ts, and pi inherits it through env(1)'s exec).
// - Unreadable, mismatched or non-Linux means no signal and a reason; the caller then falls back to
//   `hc kill`. Nothing is guessed. Pids 0 and 1 are refused before anything is read.

import { readFileSync } from "node:fs";
import type { SignalOutcome, SignalProcess } from "../ports/runtime.ts";

export interface ProcessSignalHost {
  platform: string;
  /** Raw `/proc/<pid>/environ` contents; throws when unreadable. */
  readEnviron(pid: number): string;
  kill(pid: number, signal: "SIGTERM"): void;
}

export const nodeProcessSignalHost: ProcessSignalHost = {
  platform: process.platform,
  readEnviron: (pid) => readFileSync(`/proc/${pid}/environ`, "latin1"),
  kill: (pid, signal) => {
    process.kill(pid, signal);
  },
};

export function createProcessSignaler(
  host: ProcessSignalHost = nodeProcessSignalHost,
): SignalProcess {
  return (pid, signal, runId): SignalOutcome => {
    if (!Number.isInteger(pid) || pid <= 1)
      return { sent: false, reason: `pid ${pid} is not a process that can be this agent's` };
    if (host.platform !== "linux")
      return {
        sent: false,
        reason: `pids are only verified on Linux, and this is ${host.platform}`,
      };
    let environ: string;
    try {
      environ = host.readEnviron(pid);
    } catch (error) {
      return {
        sent: false,
        reason: `its environment could not be read to confirm pid ${pid} is this agent (${error instanceof Error ? error.message : String(error)}), as when hc runs in another pid namespace`,
      };
    }
    if (!environ.split("\0").includes(`PELEGATE_RUN_ID=${runId}`))
      return {
        sent: false,
        reason: `pid ${pid} does not carry PELEGATE_RUN_ID=${runId}, so it is not this agent's pi (a wrapper, a reused pid or another pid namespace)`,
      };
    try {
      host.kill(pid, signal);
    } catch (error) {
      return {
        sent: false,
        reason: `signalling pid ${pid} failed (${error instanceof Error ? error.message : String(error)})`,
      };
    }
    return { sent: true };
  };
}
