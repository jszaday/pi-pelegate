// The pi-free half of agent definition loading, for processes that are not pi (the CLI's MCP
// server for a Claude Code owner): same directories as the pi source, frontmatter read by the
// small parser in neutral-frontmatter.ts. The config directory name and agent directory arrive
// from the caller, because pi's CONFIG_DIR_NAME is not importable here.

import { join } from "node:path";
import type { DefinitionSource, SkillRef } from "../ports/definitions.ts";
import { parseNeutralFrontmatter } from "./neutral-frontmatter.ts";

export interface NeutralDefinitionSourceOptions {
  /** Directory holding the bundled definitions (`src/definitions/agents`). */
  bundledRoot: string;
  /** pi's agent directory, as the pi source resolves it. */
  agentDir: string;
  /** pi's per-project config directory name (`.pi`), where project definitions live. */
  configDirName: string;
  /** Whether the project at `cwd` is trusted; untrusted projects contribute no definitions. */
  isProjectTrusted(cwd: string): boolean;
  /** Receives the named warning each time skills cannot be resolved. */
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

    // TODO(neutral-definition-skills): skills resolve through pi's loader, which this source cannot
    // use; it returns none, so a definition that lists skills fails its launch plan.
    async resolveSkills(names): Promise<SkillRef[]> {
      if (names.length)
        options.onWarning?.(
          `Skills ${names.join(", ")} cannot be resolved outside pi, so the launch of a definition that lists them fails. Run delegation from a pi session, or remove skills from that definition.`,
        );
      return [];
    },
  };
}
