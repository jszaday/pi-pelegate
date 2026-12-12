// Runs one `freehand -p - --json` process (FreeHand docs/usage.md, "Headless runs") for the driver
// and reports what it did. The task goes in on stdin, never argv. The process gets its own process
// group (`detached`) so a terminal Ctrl-C reaches only the driver, which decides what to do with it;
// an interrupt is then exactly one SIGINT to the pid this module spawned and holds, so it can never
// signal a stranger (the "prove identity" rule, docs/prior-art.md idea 11).

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  parseFreehandLine,
  type FreehandEvent,
  type FreehandRunOutcome,
} from "./freehand-events.ts";

/** How much of stderr is kept for a failure message. */
const STDERR_TAIL_BYTES = 2048; // pelegate-protocol: bounds the diagnostic text of one failed run

export interface FreehandSpawn {
  /** Absolute path of the `freehand` executable (resolved by the owner). */
  command: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  /** The task text, written to stdin. */
  stdin: string;
  onEvent(event: FreehandEvent): void;
}

export interface FreehandRun {
  /** The spawned process's pid; undefined when it never started. */
  readonly pid: number | undefined;
  /** One SIGINT to the spawned pid, nothing else; false when it already ended. Idempotent. */
  interrupt(): boolean;
  /** Resolves once the process ended and its output was read; never rejects. */
  readonly done: Promise<FreehandRunOutcome>;
}

/** The seam the session tests replace with a scripted fake. */
export type FreehandLauncher = (spawnInput: FreehandSpawn) => FreehandRun;

export const spawnFreehand: FreehandLauncher = (input) => {
  let exited = false;
  const child = spawn(input.command, [...input.args], {
    cwd: input.cwd,
    env: { ...input.env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  let stderrTail = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
  });
  let malformedLines = 0;
  let toolStarts = 0;
  let result: FreehandRunOutcome["result"];
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    const event = parseFreehandLine(line);
    if (event === undefined) {
      if (line.trim() !== "") malformedLines++;
      return;
    }
    if (event.type === "tool_start") toolStarts++;
    if (event.type === "result") result = event;
    try {
      input.onEvent(event);
    } catch {
      // an observer's failure must not stop the stream; the session logs its own errors
    }
  });
  child.stdin.on("error", () => {}); // EPIPE when the process died before reading; `done` reports why
  child.stdin.end(input.stdin);
  const done = new Promise<FreehandRunOutcome>((resolve) => {
    let spawnError: string | undefined;
    child.once("error", (error) => {
      spawnError = error.message;
      exited = true;
      resolve({
        code: null,
        signal: null,
        spawnError,
        stderrTail,
        malformedLines,
        toolStarts,
      });
    });
    child.once("close", (code, signal) => {
      exited = true;
      resolve({
        code,
        signal,
        stderrTail,
        ...(result !== undefined ? { result } : {}),
        malformedLines,
        toolStarts,
      });
    });
  });
  return {
    pid: child.pid,
    interrupt() {
      if (exited || child.pid === undefined) return false;
      try {
        child.kill("SIGINT"); // ChildProcess.kill signals the pid it spawned, not the group
        return true;
      } catch {
        return false;
      }
    },
    done,
  };
};
