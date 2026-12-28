// Reads the settings files Claude Code reads for a session in one folder (#68). The files only: what
// they mean is judged in kinds/claude-plugins.ts. Where they are: code.claude.com/docs/en/settings.

import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Env } from "../ports/runtime.ts";

export type SettingsFiles =
  | { ok: true; files: { path: string; text: string }[] }
  /** A file that exists and could not be read; `reason` never holds any of its text. */
  | { ok: false; path: string; reason: string };

class Unreadable extends Error {
  readonly path: string;
  constructor(path: string, reason: string) {
    super(reason);
    this.path = path;
  }
}

/** The text of the file at `path`, or undefined when nothing is there. */
async function textOf(path: string): Promise<string | undefined> {
  try {
    // Checked first: reading a pipe would never end.
    if (!(await stat(path)).isFile()) throw new Unreadable(path, "it is not a regular file");
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Unreadable) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new Unreadable(path, code ?? "it could not be read");
  }
}

/** The closest folder at or above `from` that has a `.git` entry. */
async function repositoryRoot(from: string): Promise<string | undefined> {
  for (let dir = from; ; dir = dirname(dir)) {
    try {
      await stat(join(dir, ".git"));
      return dir;
    } catch {
      if (dirname(dir) === dir) return undefined;
    }
  }
}

/** For a git worktree, the root of the main checkout, whose local settings Claude Code also reads. */
async function mainCheckout(root: string): Promise<string | undefined> {
  const entry = join(root, ".git");
  if (!(await stat(entry)).isFile()) return undefined;
  const gitDir = (await textOf(entry))?.match(/^gitdir: (.+?)\s*$/mu)?.[1];
  if (gitDir === undefined) return undefined;
  const own = resolve(root, gitDir);
  const common = (await textOf(join(own, "commondir")))?.trim();
  if (!common) return undefined;
  const shared = resolve(own, common);
  return basename(shared) === ".git" ? dirname(shared) : undefined;
}

/**
 * The user's settings, and the project's and local ones of `cwd`, of the repository it is in and of
 * that repository's main checkout. A file Claude Code would not read in this folder may be among
 * them, which only turns more plugins off.
 */
export async function readClaudeSettings(
  cwd: string,
  env: Env,
  signal?: AbortSignal,
): Promise<SettingsFiles> {
  signal?.throwIfAborted();
  const paths = new Set<string>();
  try {
    let folder = resolve(cwd);
    try {
      folder = await realpath(folder);
    } catch {
      // A folder that cannot be resolved is read as it was named.
    }
    const config = env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, ".claude") : undefined);
    if (config !== undefined) paths.add(join(resolve(folder, config), "settings.json"));
    const root = await repositoryRoot(folder);
    const main = root === undefined ? undefined : await mainCheckout(root);
    for (const dir of [folder, root, main])
      if (dir !== undefined)
        for (const name of ["settings.json", "settings.local.json"])
          paths.add(join(dir, ".claude", name));
    const files: { path: string; text: string }[] = [];
    for (const path of paths) {
      signal?.throwIfAborted();
      const text = await textOf(path);
      if (text !== undefined) files.push({ path, text });
    }
    return { ok: true, files };
  } catch (error) {
    if (error instanceof Unreadable) return { ok: false, path: error.path, reason: error.message };
    throw error;
  }
}
