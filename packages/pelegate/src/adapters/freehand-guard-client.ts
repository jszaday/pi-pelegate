// The driver's side of the FreeHand guard (freehand-guard.ts): starts the guard once, and wraps the
// FreeHand launcher so every run's process group is reported to it while the run lives.

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { encodeGuardMessage, GUARD_ENV, type GuardMessage } from "./freehand-guard.ts";
import type { FreehandLauncher } from "./freehand-process.ts";

export interface FreehandGuard {
  /** Records a run's process group (the spawned pid, as FreeHand runs detached). */
  track(pid: number, token: string): void;
  untrack(pid: number): void;
}

export interface GuardSpawn {
  /** The node executable and the pelegate entry point that routes `freehand-guard`. */
  nodePath: string;
  mainPath: string;
  graceMs: number;
  /** The file the guard's lines go to (created with its directory). */
  logPath: string;
  /** Called once when the guard cannot be written to any more (it died). */
  onLost(reason: string): void;
}

/** Starts the guard in its own session; throws when it cannot be started. */
export function startFreehandGuard(
  input: GuardSpawn,
): FreehandGuard & { stop(): void; readonly pid: number | undefined } {
  mkdirSync(dirname(input.logPath), { recursive: true });
  const log = openSync(input.logPath, "a");
  const child = (() => {
    try {
      return spawn(
        input.nodePath,
        [input.mainPath, "freehand-guard", "--grace-ms", String(input.graceMs)],
        { stdio: ["pipe", "ignore", log], detached: true },
      );
    } finally {
      closeSync(log);
    }
  })();
  const pipe = child.stdin;
  if (pipe === null) throw new Error("the guard was started without a stdin pipe");
  child.unref();
  let lost = false;
  const lose = (reason: string) => {
    if (lost) return;
    lost = true;
    input.onLost(reason);
  };
  child.once("error", (error) => lose(error.message));
  child.once("exit", (code, signal) =>
    lose(`the guard exited early (${signal ?? `code ${code}`})`),
  );
  pipe.on("error", (error) => lose(error.message));
  const send = (message: GuardMessage) => {
    if (lost || !pipe.writable) return;
    pipe.write(encodeGuardMessage(message));
  };
  return {
    pid: child.pid,
    track: (pid, token) => send({ op: "run", pid, token }),
    untrack: (pid) => send({ op: "end", pid }),
    stop: () => {
      lost = true; // a deliberate end is not a loss
      pipe.end();
    },
  };
}

/**
 * Wraps a launcher: each run gets a fresh token in its environment and is recorded with the guard from
 * its start until it ends. A run that never started (no pid) is not recorded.
 */
export function guardedLauncher(
  inner: FreehandLauncher,
  guard: FreehandGuard,
  newToken: () => string = randomUUID,
): FreehandLauncher {
  return (input) => {
    const token = newToken();
    const run = inner({ ...input, env: { ...input.env, [GUARD_ENV]: token } });
    const pid = run.pid;
    if (pid !== undefined) {
      guard.track(pid, token);
      void run.done.then(() => guard.untrack(pid));
    }
    return run;
  };
}
