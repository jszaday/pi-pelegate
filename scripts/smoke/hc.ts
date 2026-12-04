// The hc CLI, always run with the smoke's isolated env (env.ts). Each call has a timeout and
// throws an error naming the command, its exit status and its stderr.

import { execFile } from "node:child_process";
import { SMOKE } from "./config.ts";

export interface HcTerminal {
  address: string;
  argv?: string[];
  labels?: Record<string, string>;
  parent?: string | null;
  state?: string;
  pid?: number | null;
  status?: { app?: string; state?: string } | null;
  turn?: number;
}

export interface Hc {
  run(args: string[], timeoutMs?: number): Promise<string>;
  json<T>(args: string[], timeoutMs?: number): Promise<T>;
  list(all: boolean): Promise<HcTerminal[]>;
}

export function hcCli(env: NodeJS.ProcessEnv, bin = "hc"): Hc {
  const run = (args: string[], timeoutMs: number = SMOKE.timeouts.hcCallMs): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(
        bin,
        args,
        { env, timeout: timeoutMs, encoding: "utf8", maxBuffer: 1 << 24 },
        (error, stdout, stderr) => {
          if (error)
            reject(
              new Error(
                `hc ${args.join(" ")} failed (${error.code ?? error.signal ?? "error"}): ${String(stderr).trim() || error.message}. Check the isolated core is running (hc server status under the smoke env).`,
              ),
            );
          else resolve(stdout);
        },
      );
    });
  const json = async <T>(args: string[], timeoutMs?: number): Promise<T> => {
    // Before `--`, so the flag never reaches the program `hc run` starts.
    const dashes = args.indexOf("--");
    const flagged =
      dashes < 0
        ? [...args, "--json"]
        : [...args.slice(0, dashes), "--json", ...args.slice(dashes)];
    const out = await run(flagged, timeoutMs);
    try {
      return JSON.parse(out) as T;
    } catch {
      throw new Error(`hc ${args.join(" ")} --json printed non-JSON output: ${out.slice(0, 500)}`);
    }
  };
  const list = async (all: boolean): Promise<HcTerminal[]> => {
    const out = await json<{ terminals?: HcTerminal[] } | HcTerminal[]>(
      all ? ["ls", "--all"] : ["ls"],
    );
    return Array.isArray(out) ? out : (out.terminals ?? []);
  };
  return { run, json, list };
}
