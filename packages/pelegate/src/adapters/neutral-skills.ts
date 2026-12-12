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
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface NeutralSkill {
  name: string;
  filePath: string;
}

const FENCE_LENGTH = 3; // pelegate-protocol: the length of the --- fence
const AFTER_OPEN_FENCE = 4; // pelegate-protocol: --- plus its newline
const MAX_DESCRIPTION_LENGTH = 1024; // pelegate-protocol: the Agent Skills description limit, as pi applies it
const MAX_NAME_LENGTH = 64; // pelegate-protocol: the Agent Skills name limit, as pi applies it

const VALUE_GROUP = 2; // pelegate-protocol: capture group of KEY holding the value
const TILDE_PREFIX = 2; // pelegate-protocol: the length of "~/"
const KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*)|[ \t]*)$/u;
const BLOCK = /^([>|])[+-]?\d?$/u;
const NON_STRING_PLAIN = /^(?:~|null|true|false|-?(?:\d+\.?\d*|\.\d+)|0x[0-9a-f]+)$/iu;

/** The text before an unquoted ` #` comment, for a plain scalar. */
const stripPlainComment = (text: string): string => text.replace(/(?:^|\s)#.*$/u, "");

const HEX_RADIX = 16; // pelegate-protocol: base of YAML \x \u \U escapes
const HEX_ESCAPE: Record<string, number> = { x: 2, u: 4, U: 8 }; // pelegate-protocol: YAML escape digit counts
const SIMPLE_ESCAPE: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  b: "\b",
  f: "\f",
  0: "\0",
}; // pelegate-protocol: YAML 1.2 double-quoted escapes

function unquote(text: string): string {
  const quote = text[0]!;
  let out = "";
  for (let i = 1; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === '"' && ch === "\\" && i + 1 < text.length) {
      const next = text[++i]!;
      const hex = HEX_ESCAPE[next];
      if (hex && /^[0-9a-f]+$/iu.test(text.slice(i + 1, i + 1 + hex))) {
        out += String.fromCodePoint(Number.parseInt(text.slice(i + 1, i + 1 + hex), HEX_RADIX));
        i += hex;
      } else out += SIMPLE_ESCAPE[next] ?? next;
    } else if (quote === "'" && ch === "'" && text[i + 1] === "'") {
      out += "'";
      i++;
    } else if (ch === quote) return out;
    else out += ch;
  }
  return out;
}

/**
 * The string value of one top-level frontmatter key, read tolerantly: plain, quoted (also over
 * several lines), and folded `>` or literal `|` block scalars. Nested mappings, lists and every
 * other key are ignored, so YAML that pi's parser accepts is never refused here. Non-string
 * scalars (numbers, booleans, null) read as absent, as `typeof === "string"` does in pi.
 */
export function readSkillField(text: string, field: string): string | undefined {
  const normalized = text.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  if (!normalized.startsWith("---")) return undefined;
  const end = normalized.indexOf("\n---", FENCE_LENGTH);
  if (end === -1) return undefined;
  const lines = normalized.slice(AFTER_OPEN_FENCE, end).split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = KEY.exec(lines[i]!);
    if (match?.[1] !== field) continue;
    const rest: string[] = [];
    while (i + 1 < lines.length && (lines[i + 1] === "" || /^[ \t]/u.test(lines[i + 1]!)))
      rest.push(lines[++i]!);
    const value = (match[VALUE_GROUP] ?? "").trim();
    const block = BLOCK.exec(stripPlainComment(value).trim());
    if (block) {
      const body = rest;
      const indent = Math.min(
        ...body.filter((l) => l.trim() !== "").map((l) => /^[ \t]*/u.exec(l)![0].length),
      );
      const stripped = body.map((l) => l.slice(Math.min(indent, l.length)));
      if (block[1] === "|") return stripped.join("\n").trimEnd();
      return stripped
        .join("\n")
        .replace(/([^\n])\n(?=[^\n\s])/gu, "$1 ")
        .replace(/\n\n/gu, "\n")
        .trimEnd();
    }
    if (value === "" || value.startsWith("#")) return undefined; // nested mapping or list
    const joined = [value, ...rest.filter((l) => l.trim() !== "").map((l) => l.trim())].join(" ");
    if (joined.startsWith('"') || joined.startsWith("'")) return unquote(joined);
    const plain = stripPlainComment(joined).trim();
    // YAML refuses a `: ` inside a plain scalar, so pi skips the file; so does this.
    if (/:(?:\s|$)/u.test(plain))
      throw new Error(
        `${field}: the plain value "${plain}" contains ": ". Quote the value or rewrite it`,
      );
    return NON_STRING_PLAIN.test(plain) ? undefined : plain;
  }
  return undefined;
}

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
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    warn(
      `Skill file ${filePath} cannot be read: ${error instanceof Error ? error.message : String(error)}. Check its permissions.`,
    );
    return undefined;
  }
  let description: string | undefined;
  let declaredName: string | undefined;
  try {
    description = readSkillField(text, "description");
    declaredName = readSkillField(text, "name");
  } catch (error) {
    if (declared)
      warn(
        `Skill file ${filePath} is skipped: ${error instanceof Error ? error.message : String(error)}.`,
      );
    return undefined;
  }
  if (description === undefined || description.trim() === "") {
    if (declared)
      warn(`Skill file ${filePath} is skipped: description is required. Add a description field.`);
    return undefined;
  }
  if (description.length > MAX_DESCRIPTION_LENGTH)
    warn(
      `Skill file ${filePath}: description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length}). Shorten it.`,
    );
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
  // pi resolves both directories like paths: `~` expands, relative ones resolve against the cwd.
  const expand = (path: string) =>
    path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(TILDE_PREFIX)) : path;
  const cwd = resolve(expand(options.cwd));
  const agentDir = resolve(cwd, expand(options.agentDir));
  const roots = [join(agentDir, "skills")];
  if (options.includeProject) roots.push(join(cwd, options.configDirName, "skills"));
  const byName = new Map<string, NeutralSkill>();
  const seen = new Set<string>();
  for (const root of roots)
    for (const skill of walk(root, true, options.warn)) {
      let real = skill.filePath;
      try {
        real = realpathSync(skill.filePath);
      } catch {
        // a file that vanished mid-scan keys by its own path
      }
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
