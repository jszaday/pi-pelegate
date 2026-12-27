// What a delegated Claude Code child may not start because of the project it works in. It loads no
// project definitions, so it cannot apply one that restricts or disables an agent; starting the
// bundled or global definition of that name instead would give more than the project allows. Such a
// name is refused. The files are found by the catalog's own walk, in the directory the definition
// source gives a trusted project.

import { readFile, stat } from "node:fs/promises";
import type { DefinitionCatalog, DefinitionRefusal } from "../ports/definitions.ts";
import { definitionFiles, type FrontmatterParser } from "./catalog.ts";

export interface ProjectRefusalOptions {
  /** The project definition directory of `cwd`, as the definition source names it. */
  projectRoot(cwd: string): string;
  parseFrontmatter: FrontmatterParser;
  maxFileBytes(): number;
  /** The names this agent may start; only these are reported by `list`. */
  allowed: readonly string[];
}

interface Scan {
  /** Set when some file cannot be told apart by name: every name is then refused. */
  all?: DefinitionRefusal;
  names: Map<string, DefinitionRefusal>;
}

function unreadable(path: string, error: unknown): DefinitionRefusal {
  const why = error instanceof Error ? error.message : String(error);
  return {
    cause: `The project definitions could not all be read, so no agent can be told apart from a restricted one. ${path} failed with ${JSON.stringify(why)}`,
    action: `Fix or remove ${path}, then try again; or do the work yourself.`,
  };
}

function refused(path: string, name: string): DefinitionRefusal {
  return {
    cause: `${path} in this project defines ${JSON.stringify(name)}. A delegated Claude Code child does not load project definitions, so it cannot apply what that file restricts, and does not start the agent.`,
    action:
      "Do that work yourself, or tell your owner that it needs an agent this session cannot start.",
  };
}

/** What stands between the `---` fences, found as pi finds it; undefined without a closed block. */
function frontmatterBlock(content: string): string | undefined {
  const text = content.replace(/^\u{FEFF}/u, "").replace(/\r\n?/gu, "\n");
  const end = text.startsWith("---") ? text.indexOf("\n---", "---".length) : -1;
  return end < 0 ? undefined : text.slice("---".length, end);
}

/**
 * The name of a file the parser refused, from its one unindented `name:` line; undefined when that
 * does not settle it.
 */
function nameLine(content: string, parse: FrontmatterParser): string | undefined {
  const lines = content.replace(/^\u{FEFF}/u, "").split(/\r\n?|\n/u);
  const end = lines.indexOf("---", 1);
  if (lines[0] !== "---" || end < 0) return undefined;
  const at = lines.flatMap((line, i) => (i < end && /^name[ \t]*:/u.test(line) ? [i] : []));
  // An indented line after it would continue the value.
  if (at.length !== 1 || /^[ \t]/u.test(lines[at[0]! + 1]!)) return undefined;
  try {
    const { name } = parse(`---\n${lines[at[0]!]}\n---\n`).frontmatter;
    return typeof name === "string" && name ? name : undefined;
  } catch {
    return undefined;
  }
}

async function scan(root: string, o: ProjectRefusalOptions): Promise<Scan> {
  const names = new Map<string, DefinitionRefusal>();
  try {
    if (!(await stat(root)).isDirectory()) return { names };
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR"
      ? { names }
      : { names, all: unreadable(root, error) };
  }
  let paths: string[];
  try {
    paths = await definitionFiles(root);
  } catch (error) {
    return { names, all: unreadable(root, error) };
  }
  for (const path of paths) {
    let content: string | undefined;
    try {
      const info = await stat(path);
      // pi skips a directory, or a link to one: it defines no agent.
      if (info.isDirectory()) continue;
      const { size } = info;
      if (size > o.maxFileBytes())
        throw new Error(`it is ${size} bytes, over delegation.definitionFileMaxBytes`);
      content = await readFile(path, "utf8");
      const { name } = o.parseFrontmatter(content).frontmatter;
      if (typeof name === "string" && name) names.set(name, refused(path, name));
      // A `name` line this parser lost, or did not read as a string, may still name an agent to pi.
      // Without such a line, a file that parses and names nothing defines no agent.
      else if (/^(?:name|"name"|'name')[ \t]*:/mu.test(frontmatterBlock(content) ?? ""))
        return {
          names,
          all: unreadable(path, new Error("its name line does not give a name that can be told")),
        };
    } catch (error) {
      // A dangling link, such as an editor's lock file, or a file removed since the walk.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      // Without `name` anywhere in its frontmatter a file can name no agent.
      if (content !== undefined && frontmatterBlock(content)?.includes("name") === false) continue;
      const name = content === undefined ? undefined : nameLine(content, o.parseFrontmatter);
      if (name === undefined) return { names, all: unreadable(path, error) };
      names.set(name, refused(path, name));
    }
  }
  return { names };
}

/** `catalog` (which loads no project definitions) without the names the project's files speak for. */
export function refuseProjectDefinitions(
  catalog: DefinitionCatalog,
  o: ProjectRefusalOptions,
): DefinitionCatalog {
  const refusal = async (name: string, cwd: string) => {
    const found = await scan(o.projectRoot(cwd), o);
    return found.all ?? found.names.get(name);
  };
  return {
    refusal,
    async list(cwd, signal) {
      const listing = await catalog.list(cwd, signal);
      const found = await scan(o.projectRoot(cwd), o);
      const warnings = [...listing.warnings];
      if (found.all && o.allowed.length > 0)
        warnings.push(`No agent can be started from here. ${found.all.action} ${found.all.cause}`);
      else
        for (const name of o.allowed) {
          const why = found.names.get(name);
          if (why)
            warnings.push(
              `Agent ${JSON.stringify(name)} cannot be started from here. ${why.action} ${why.cause}`,
            );
        }
      return {
        definitions: listing.definitions.filter((d) => !found.all && !found.names.has(d.name)),
        warnings,
      };
    },
    async get(name, cwd, signal) {
      return (await refusal(name, cwd)) ? undefined : catalog.get(name, cwd, signal);
    },
    plan: (definition, options) => catalog.plan(definition, options),
  };
}
