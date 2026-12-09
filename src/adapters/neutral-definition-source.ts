// The pi-free half of agent definition loading, for processes that are not pi (the CLI's MCP
// server for a Claude Code owner): same directories as the pi source, frontmatter read by the
// small parser in neutral-frontmatter.ts. The config directory name and agent directory arrive
// from the caller, because pi's CONFIG_DIR_NAME is not importable here.

import { join } from "node:path";
import type { DefinitionSource, SkillRef } from "../ports/definitions.ts";
import { parseNeutralFrontmatter } from "./neutral-frontmatter.ts";
import { discoverNeutralSkills } from "./neutral-skills.ts";

export interface NeutralDefinitionSourceOptions {
  /** Directory holding the bundled definitions (`src/definitions/agents`). */
  bundledRoot: string;
  /** pi's agent directory, as the pi source resolves it. */
  agentDir: string;
  /** pi's per-project config directory name (`.pi`), where project definitions live. */
  configDirName: string;
  /** Whether the project at `cwd` is trusted; untrusted projects contribute no definitions. */
  isProjectTrusted(cwd: string): boolean;
  /** Receives each warning skill discovery raises (an unreadable or invalid SKILL.md, a shadowed name). */
  onWarning?(message: string): void;
}

export interface NeutralDefinitionSource extends DefinitionSource {
  legacyGlobalRoots(): string[];
  parseFrontmatter: typeof parseNeutralFrontmatter;
}

const PELEGATE_DIR = "pelegate";
const AGENTS_DIR = "agents";

export function createNeutralDefinitionSource(
  options: NeutralDefinitionSourceOptions,
): NeutralDefinitionSource {
  return {
    roots(cwd) {
      return {
        builtin: options.bundledRoot,
        global: join(options.agentDir, PELEGATE_DIR, AGENTS_DIR),
        ...(options.isProjectTrusted(cwd)
          ? {
              project: join(cwd, options.configDirName, PELEGATE_DIR, AGENTS_DIR),
            }
          : {}),
      };
    },

    parseFrontmatter: parseNeutralFrontmatter,

    legacyGlobalRoots() {
      return [join(options.agentDir, AGENTS_DIR)];
    },

    // TODO(neutral-definition-context-files): P3. No AGENTS.md-style context files are loaded here, and
    // skill discovery skips pi's ignore-file filtering and settings skill paths; see TODO.md.
    // Skills are for pi children (a Claude definition never reaches this: its skills are an error
    // upstream), so the lookup mirrors pi's default discovery without pi; see neutral-skills.ts.
    async resolveSkills(names, cwd): Promise<SkillRef[]> {
      if (!names.length) return [];
      const found = discoverNeutralSkills({
        agentDir: options.agentDir,
        cwd,
        configDirName: options.configDirName,
        includeProject: options.isProjectTrusted(cwd),
        warn: (message) => options.onWarning?.(message),
      });
      const out: SkillRef[] = [];
      for (const name of names) {
        const skill = found.get(name);
        if (skill) out.push({ name, path: skill.filePath });
      }
      return out;
    },
  };
}
