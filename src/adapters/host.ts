// Node implementations of the small host seams the roots pass to services: the launch host
// (absolute pi path for R2's `env -i` wrapper, directory checks), the endpoint resolver's file
// reader, and the id source.

import { randomUUID } from "node:crypto";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import type { Env, IdGen } from "../ports/runtime.ts";

/** Same shape as services/launch.ts `LaunchHost`; adapters may not import services. */
export interface NodeLaunchHost {
  resolveCommand(command: string, signal?: AbortSignal): Promise<string | undefined>;
  pathKind(path: string, signal?: AbortSignal): Promise<"file" | "directory" | "missing" | "other">;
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
