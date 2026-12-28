// Node implementations of the small host seams the roots pass to services: the launch host
// (absolute pi path for R2's `env -i` wrapper, directory checks), the endpoint resolver's file
// reader, and the id source.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import type { Env, IdGen } from "../ports/runtime.ts";
import { readClaudeSettings, type SettingsFiles } from "./claude-settings.ts";

const MAX_OUTPUT_BYTES = 8388608; // pelegate-protocol: far above any plugin listing

/** Same shape as services/launch.ts `LaunchHost`; adapters may not import services. */
export interface NodeLaunchHost {
  resolveCommand(command: string, signal?: AbortSignal): Promise<string | undefined>;
  pathKind(path: string, signal?: AbortSignal): Promise<"file" | "directory" | "missing" | "other">;
  runCommand(
    request: {
      file: string;
      args: readonly string[];
      cwd: string;
      env: Env;
      timeoutMs: number;
    },
    signal?: AbortSignal,
  ): Promise<{ ok: true; stdout: string } | { ok: false; reason: string }>;
  readClaudeSettings(
    request: { cwd: string; env: Env },
    signal?: AbortSignal,
  ): Promise<SettingsFiles>;
  /** The canonical real path, or undefined when it cannot be resolved (missing, unreadable). */
  realpath(path: string, signal?: AbortSignal): Promise<string | undefined>;
}

async function executableFile(path: string): Promise<string | undefined> {
  try {
    const real = await realpath(path);
    if (!(await stat(real)).isFile()) return undefined;
    await access(real, constants.X_OK);
    // The resolved path, not the link: a later `env -i` exec must not depend on PATH or cwd.
    return real;
  } catch {
    return undefined;
  }
}

/**
 * `resolveCommand`: an absolute command is checked as is; a bare name is searched on the owner's
 * PATH (from `env`, never the hc core's). A relative path with a slash is refused, since the child
 * runs in another cwd.
 */
export function createNodeLaunchHost(env: Env): NodeLaunchHost {
  return {
    async resolveCommand(command, signal) {
      signal?.throwIfAborted();
      if (command === "") return undefined;
      if (isAbsolute(command)) return executableFile(command);
      if (command.includes("/")) return undefined;
      for (const dir of (env.PATH ?? "").split(delimiter)) {
        if (dir === "" || !isAbsolute(dir)) continue;
        const found = await executableFile(join(dir, command));
        if (found !== undefined) return found;
      }
      return undefined;
    },
    async pathKind(path, signal) {
      signal?.throwIfAborted();
      try {
        const info = await stat(path);
        if (info.isDirectory()) return "directory";
        if (info.isFile()) return "file";
        return "other";
      } catch {
        return "missing";
      }
    },
    runCommand({ file, args, cwd, env: childEnv, timeoutMs }, signal) {
      signal?.throwIfAborted();
      return new Promise((done, abort) => {
        // Its own process group, so that a kill also ends whatever it started.
        const child = spawn(file, args, {
          cwd,
          env: childEnv,
          detached: true,
          stdio: ["ignore", "pipe", "ignore"],
        });
        const chunks: Buffer[] = [];
        let size = 0;
        let failure: string | undefined;
        const kill = (reason?: string) => {
          failure ??= reason;
          try {
            if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
          } catch {
            // The group is already gone.
          }
          child.stdout.destroy();
        };
        const onAbort = () => kill();
        const timer = setTimeout(() => kill(`it did not finish within ${timeoutMs} ms`), timeoutMs);
        signal?.addEventListener("abort", onAbort, { once: true });
        const settle = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        child.stdout.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_OUTPUT_BYTES) kill(`it printed more than ${MAX_OUTPUT_BYTES} bytes`);
          else chunks.push(chunk);
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
          settle();
          done({ ok: false, reason: `it could not be run (${error.code ?? error.name})` });
        });
        child.on("close", (code, killedBy) => {
          settle();
          if (signal?.aborted) abort(signal.reason);
          else if (failure !== undefined) done({ ok: false, reason: failure });
          else if (killedBy) done({ ok: false, reason: `it was killed by ${killedBy}` });
          else if (code !== 0) done({ ok: false, reason: `it exited with code ${code}` });
          else done({ ok: true, stdout: Buffer.concat(chunks).toString("utf8") });
        });
      });
    },
    readClaudeSettings: ({ cwd, env: childEnv }, signal) =>
      readClaudeSettings(cwd, childEnv, signal),
    async realpath(path, signal) {
      signal?.throwIfAborted();
      try {
        return await realpath(path);
      } catch {
        return undefined;
      }
    },
  };
}

/** backend/hc-endpoint.ts `HcEndpointFs`, restated because adapters may not import backend/. */
export interface NodeEndpointFs {
  readText(path: string): string | undefined;
  isDir(path: string): boolean;
  realpath(path: string): string | undefined;
}

/** The endpoint resolver's reads, over node:fs. */
export const nodeEndpointFs: NodeEndpointFs = {
  readText(path) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
  isDir(path) {
    try {
      accessSync(path);
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
  realpath(path) {
    try {
      return realpathSync(path);
    } catch {
      return undefined;
    }
  },
};

export const nodeIds: IdGen = { uuid: () => randomUUID() };
