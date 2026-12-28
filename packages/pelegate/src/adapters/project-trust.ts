// Whether a project folder is trusted: the one rule for what pelegate reads from a project and for
// the flag its children get. The user's word is the decision pi saved in `<agentDir>/trust.json` for
// the folder or the closest one above it, else `defaultProjectTrust`, or what pi was told for this
// session. pi also answers "trusted" without asking for a folder that holds none of the files it
// gates, which `.pi/pelegate` is not one of, so that answer alone does not count here.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function canonical(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/** The object in the JSON file at `path`; empty when there is no file. Throws when it is unusable. */
function readObject(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const value: unknown = JSON.parse(text.replace(/^\u{FEFF}/u, ""));
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("not an object");
  return value as Record<string, unknown>;
}

/** Whether pi's own record trusts `cwd`. A record that cannot be read trusts nothing. */
export function savedProjectTrust(agentDir: string, cwd: string): boolean {
  try {
    const saved = readObject(join(agentDir, "trust.json"));
    for (let dir = canonical(cwd); ; dir = dirname(dir)) {
      const decision = saved[dir];
      if (typeof decision === "boolean") return decision;
      if (dirname(dir) === dir) break;
    }
    return readObject(join(agentDir, "settings.json")).defaultProjectTrust === "always";
  } catch {
    return false;
  }
}

/** What the last `--approve` or `--no-approve` before `--` said, as pi reads them. */
function approvedByFlag(argv: readonly string[]): boolean {
  const end = argv.indexOf("--");
  const flags = (end < 0 ? argv : argv.slice(0, end)).filter((arg) =>
    ["--approve", "-a", "--no-approve", "-na"].includes(arg),
  );
  const last = flags.at(-1);
  return last === "--approve" || last === "-a";
}

/**
 * Whether a pi session trusts its own folder: pi says so, and either pi would have asked there
 * (`asks`, pi's `hasTrustRequiringProjectResources` when the session started) or the user said so.
 */
export function ownTrust(session: {
  agentDir: string;
  cwd: string;
  argv: readonly string[];
  asks: boolean;
  says(): boolean;
}): () => boolean {
  return () =>
    session.says() &&
    (session.asks ||
      approvedByFlag(session.argv) ||
      savedProjectTrust(session.agentDir, session.cwd));
}

function inside(folder: string, root: string): boolean {
  const rel = relative(canonical(root), canonical(folder));
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Whether an owner trusts the folder a child is to run in: its own answer for its own folder, and
 * pi's record for any other. An owner that `refuses` its own folder refuses those below it too,
 * whatever is saved for one of them.
 */
export function projectTrust(owner: {
  agentDir: string;
  cwd: string;
  own(): boolean;
  refuses(): boolean;
}): (cwd: string) => boolean {
  return (cwd) => {
    if (canonical(cwd) === canonical(owner.cwd)) return owner.own();
    if (owner.refuses() && inside(cwd, owner.cwd)) return false;
    return savedProjectTrust(owner.agentDir, cwd);
  };
}

/** Says that `cwd` holds pelegate files that are not read, and how to allow them. */
export function untrustedProjectNotice(cwd: string, trusted: boolean): string | undefined {
  const dir = join(cwd, ".pi", "pelegate");
  if (trusted || !existsSync(dir)) return undefined;
  return `${dir} was not loaded, because this project is not trusted. To allow it, run \`pi\` in ${cwd}, enter /trust, choose Trust, then restart this session. Read the files first: an agent definition can run code.`;
}
