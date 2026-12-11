// Where the pi-bg scenario gets pi-bg from: a local checkout (PELEGATE_SMOKE_PIBG_PATH) or a clone
// of a git ref (PELEGATE_SMOKE_PIBG_REF, default `main`) of PELEGATE_SMOKE_PIBG_URL. The ref must
// be a branch or tag name (a shallow clone cannot fetch an arbitrary commit).

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { SMOKE_BG } from "./config.ts";

export type PiBgSource = { kind: "path"; path: string } | { kind: "ref"; ref: string; url: string };

export interface PiBg {
  /** The pi-bg extension entry, for `pi -e`. */
  entry: string;
  sha: string;
  /** Where it came from, for the log. */
  describe: string;
}

/** The source named by `env`; a path wins over a ref. Throws, naming the action, on a bad value. */
export function piBgSource(env: NodeJS.ProcessEnv): PiBgSource {
  const { pathEnv, refEnv, urlEnv, defaultRef, defaultUrl } = SMOKE_BG.pibg;
  const path = env[pathEnv]?.trim();
  if (path) return { kind: "path", path: resolve(path) };
  const ref = env[refEnv]?.trim() || defaultRef;
  if (ref.startsWith("-") || /\s/u.test(ref))
    throw new Error(
      `smoke: ${refEnv}=${JSON.stringify(ref)} is not a branch or tag name; set it to one (for example ${defaultRef})`,
    );
  const url = env[urlEnv]?.trim() || defaultUrl;
  if (url.startsWith("-") || /\s/u.test(url))
    throw new Error(
      `smoke: ${urlEnv}=${JSON.stringify(url)} is not a repository URL or path; set it to one (for example ${defaultUrl})`,
    );
  return { kind: "ref", ref, url };
}

const run = (cmd: string, args: string[], cwd?: string): Promise<string> =>
  new Promise((resolveRun, reject) => {
    execFile(
      cmd,
      args,
      { cwd, timeout: SMOKE_BG.pibg.cloneMs, encoding: "utf8", maxBuffer: 1 << 24 },
      (error, stdout, stderr) => {
        if (error)
          reject(
            new Error(
              `${cmd} ${args.join(" ")} failed (${error.code ?? error.signal ?? "error"}): ${String(stderr).trim() || error.message}`,
            ),
          );
        else resolveRun(stdout);
      },
    );
  });

/** Checks (and for a ref, clones and installs) pi-bg under `base`, and returns its entry and SHA. */
export async function resolvePiBg(source: PiBgSource, base: string): Promise<PiBg> {
  let dir: string;
  let describe: string;
  if (source.kind === "path") {
    dir = source.path;
    describe = `local checkout ${dir}`;
  } else {
    dir = join(base, "pi-bg");
    await run("git", ["clone", "--depth", "1", "--branch", source.ref, "--", source.url, dir]);
    await run("npm", ["ci", "--no-audit", "--no-fund"], dir);
    describe = `${source.url} ref ${source.ref}`;
  }
  const entry = join(dir, "src", "index.ts");
  if (!existsSync(entry))
    throw new Error(
      `smoke: ${entry} does not exist; point ${SMOKE_BG.pibg.pathEnv} at a pi-bg checkout (or set ${SMOKE_BG.pibg.refEnv})`,
    );
  if (!existsSync(join(dir, "node_modules")))
    throw new Error(`smoke: ${dir} has no node_modules, so pi-bg cannot load; run npm ci there`);
  const sha = (await run("git", ["rev-parse", "HEAD"], dir)).trim();
  const dirty = (await run("git", ["status", "--porcelain"], dir)).trim() ? " (dirty)" : "";
  return { entry, sha: `${sha}${dirty}`, describe };
}
