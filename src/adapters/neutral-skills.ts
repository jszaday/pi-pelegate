// pi's default skill discovery without pi, for the CLI's MCP server (a Claude Code owner launching
// a pi child whose definition lists `skills`): the same two directories (`<agent dir>/skills`,
// then `<cwd>/<config dir>/skills`), the same walk (a directory with SKILL.md is one skill and is
// not descended into; otherwise direct `.md` children of the root need a description, and
// subdirectories are searched, skipping dot entries and node_modules), the same naming (the
// frontmatter name or the parent directory name; names failing the Agent Skills rules, or a
// missing description, are a warning and a skipped skill), and the same precedence (first found
// wins, a symlinked duplicate of a loaded file is skipped silently). Not ported: pi's
// .gitignore/.ignore/.fdignore filtering inside skill directories, and skill paths from settings.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseNeutralFrontmatter } from "./neutral-frontmatter.ts";

export interface NeutralSkill {
  name: string;
  filePath: string;
}

const MAX_NAME_LENGTH = 64; // pelegate-protocol: the Agent Skills name limit, as pi applies it

/** The Agent Skills name rules, as pi applies them; each failure is a warning, not a skip. */
function nameProblems(name: string): string[] {
  const problems: string[] = [];
  if (name.length > MAX_NAME_LENGTH) problems.push(`name exceeds ${MAX_NAME_LENGTH} characters`);
  if (!/^[a-z0-9-]+$/u.test(name))
    problems.push("name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)");
  if (name.startsWith("-") || name.endsWith("-"))
    problems.push("name must not start or end with a hyphen");
  if (name.includes("--")) problems.push("name must not contain consecutive hyphens");
  return problems;
}

function statOrUndefined(path: string) {
  try {
    return statSync(path);
  } catch {
    return undefined; // broken symlink
  }
}

function loadSkillFile(
  filePath: string,
  warn: (message: string) => void,
): NeutralSkill | undefined {
  const declared = basename(filePath) === "SKILL.md";
  let frontmatter: Record<string, unknown>;
  try {
    frontmatter = parseNeutralFrontmatter(readFileSync(filePath, "utf8")).frontmatter;
  } catch (error) {
    if (declared)
      warn(
        `Skill file ${filePath} is skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    return undefined;
  }
  const description = frontmatter.description;
  const hasDescription = typeof description === "string" && description.trim() !== "";
  if (!hasDescription) {
    if (declared)
      warn(`Skill file ${filePath} is skipped: description is required. Add a description field.`);
    return undefined;
  }
  const declaredName = typeof frontmatter.name === "string" ? frontmatter.name : undefined;
  const name = declaredName || basename(dirname(filePath));
  for (const problem of nameProblems(name))
    warn(`Skill file ${filePath}: ${problem}. Rename the skill.`);
  return { name, filePath };
}

function walk(
  dir: string,
  includeRootFiles: boolean,
  warn: (message: string) => void,
): NeutralSkill[] {
  if (!existsSync(dir)) return [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const own = entries.find((entry) => entry.name === "SKILL.md");
  if (own && statOrUndefined(join(dir, own.name))?.isFile()) {
    const skill = loadSkillFile(join(dir, own.name), warn);
    return skill ? [skill] : [];
  }
  const out: NeutralSkill[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const fullPath = join(dir, entry.name);
    const stats = statOrUndefined(fullPath);
    if (!stats) continue;
    if (stats.isDirectory()) out.push(...walk(fullPath, false, warn));
    else if (stats.isFile() && includeRootFiles && entry.name.endsWith(".md")) {
      const skill = loadSkillFile(fullPath, warn);
      if (skill) out.push(skill);
    }
  }
  return out;
}

/** Skills visible from `cwd` in pi's default order: the agent dir's first, so it wins a name clash. */
export function discoverNeutralSkills(options: {
  agentDir: string;
  cwd: string;
  configDirName: string;
  /** Whether `<cwd>/<config dir>/skills` may contribute (the project is trusted). */
  includeProject: boolean;
  warn(message: string): void;
}): Map<string, NeutralSkill> {
  const roots = [join(options.agentDir, "skills")];
  if (options.includeProject) roots.push(join(options.cwd, options.configDirName, "skills"));
  const byName = new Map<string, NeutralSkill>();
  const seen = new Set<string>();
  for (const root of roots)
    for (const skill of walk(root, true, options.warn)) {
      const real = realpathSync(skill.filePath);
      if (seen.has(real)) continue;
      if (byName.has(skill.name)) {
        options.warn(
          `Skill ${skill.name} at ${skill.filePath} is shadowed by ${byName.get(skill.name)!.filePath}. Rename one of them.`,
        );
        continue;
      }
      byName.set(skill.name, skill);
      seen.add(real);
    }
  return byName;
}
