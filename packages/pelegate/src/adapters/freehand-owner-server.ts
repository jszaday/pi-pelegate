// Starts and stops the `freehand web --json --no-open` server that `pelegate freehand` owns
// (docs/cli.md, "FreeHand as an owner"). The launcher starts it, so the address and the token it
// prints on its first line are the launcher's own: the line is parsed, kept in memory and dropped,
// and no failure text quotes it.
//
// Decisions:
// - The server runs in its own process group (`detached`), so a terminal Ctrl-C reaches only the
//   launcher, which decides what it means (an interrupt of the running turn), as freehand-process.ts
//   does for a child's turns.
// - Stopping signals only the process this module spawned and still holds unreaped: the group while
//   the leader has not exited (its pid cannot have been reused), SIGTERM first, SIGKILL after the
//   grace period. Never by name, never by a remembered pid across runs ("no killing by guess").
// - Output after the first line is drained and discarded: the server's own log is not ours to keep,
//   and the first line must not outlive its parse.

import { spawn } from "node:child_process";
import { parseServerLine, type ServerAddress } from "./freehand-web-client.ts";

/** How much of stderr is kept for a failure message. */
const STDERR_TAIL_BYTES = 2048; // pelegate-protocol: bounds the diagnostic text of one failed start

export interface FreehandServerSpawn {
  /** The executable (`launch.freehandCommand`). */
  command: string;
  args: readonly string[];
  cwd: string;
  /** The exact environment; nothing is inherited. */
  env: Readonly<Record<string, string>>;
  startTimeoutMs: number;
}

export interface FreehandServer {
  address: ServerAddress;
  /** The spawned pid; this module's own child, for diagnostics only. */
  pid: number;
  /** Resolves once the process has ended, however it ended; never rejects. */
  readonly exited: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
  }>;
  /** True once the process has ended. */
  hasExited(): boolean;
  /** Ends the server: SIGTERM to its group, SIGKILL after `graceMs`. Resolves when it is gone. */
  stop(graceMs: number): Promise<void>;
}

/** Removes anything shaped like the server's address or token from text that may be shown. */
export function redactToken(text: string): string {
  return text.replace(/token=[^\s&"'#]+/g, "token=[redacted]");
}

export async function startFreehandServer(input: FreehandServerSpawn): Promise<FreehandServer> {
  const child = spawn(input.command, [...input.args], {
    cwd: input.cwd,
    env: { ...input.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let stderrTail = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
  });
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
  }>((resolve) => {
    child.once("error", () => resolve({ code: null, signal: null, stderrTail }));
    child.once("exit", (code, signal) => resolve({ code, signal, stderrTail }));
  });
  let ended = false;
  void exited.then(() => {
    ended = true;
  });

  const line = await new Promise<{ line: string } | { error: string }>((resolve) => {
    let buffer = "";
    let settled = false;
    const done = (value: { line: string } | { error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(
      () =>
        done({
          error: `FreeHand did not print its address within ${input.startTimeoutMs} ms (launch.freehandOwnerStartTimeoutMs). Action: run \`freehand web --help\` to check it starts, or raise launch.freehandOwnerStartTimeoutMs.`,
        }),
      input.startTimeoutMs,
    );
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return; // drained and discarded
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end >= 0) done({ line: buffer.slice(0, end) });
    });
    child.once("error", (error: NodeJS.ErrnoException) =>
      done({
        error:
          error.code === "ENOENT"
            ? `FreeHand could not be started: ${JSON.stringify(input.command)} was not found. Action: install FreeHand, or set launch.freehandCommand to its absolute path.`
            : `FreeHand could not be started: ${redactToken(error.message)}. Action: check that launch.freehandCommand (${JSON.stringify(input.command)}) is an executable file you may run.`,
      }),
    );
    void exited.then(({ code, signal, stderrTail: tail }) =>
      done({
        error: `FreeHand exited (${signal ?? `code ${code}`}) before printing its address${tail.trim() === "" ? "" : `: ${redactToken(tail.trim())}`}. Action: fix the cause above, or run \`freehand web --help\` to check that this FreeHand supports \`web --json --no-open\`.`,
      }),
    );
  });

  const kill = async (error: string): Promise<never> => {
    await stopProcess(child, () => ended, exited, 1000); // pelegate-protocol: a server that has not yet printed its address has no work to finish
    throw new Error(error);
  };
  if ("error" in line) return kill(line.error);
  const parsed = parseServerLine(line.line);
  if (!parsed.ok) return kill(`FreeHand's address was refused: ${parsed.message}`);
  const pid = child.pid;
  if (pid === undefined) return kill("FreeHand started without a pid. Action: report this.");
  return {
    address: parsed.value,
    pid,
    exited,
    hasExited: () => ended,
    stop: (graceMs) => stopProcess(child, () => ended, exited, graceMs),
  };
}

async function stopProcess(
  child: ReturnType<typeof spawn>,
  hasExited: () => boolean,
  exited: Promise<unknown>,
  graceMs: number,
): Promise<void> {
  const pid = child.pid;
  if (hasExited() || pid === undefined) return;
  const signal = (name: NodeJS.Signals) => {
    // Only while the leader is unreaped: then `pid` is ours and its group holds only our descendants.
    if (hasExited()) return;
    try {
      process.kill(-pid, name);
    } catch {
      try {
        child.kill(name);
      } catch {
        // already gone
      }
    }
  };
  signal("SIGTERM");
  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), graceMs);
  });
  const result = await Promise.race([exited.then(() => "gone" as const), grace]);
  clearTimeout(timer);
  if (result === "late") {
    signal("SIGKILL");
    await exited;
  }
}
