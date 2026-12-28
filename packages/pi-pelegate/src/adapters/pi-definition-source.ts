// The pi-dependent half of agent definition loading (amendment A3): where definitions live, which
// skills pi can resolve, and which AGENTS.md-style context files pi would load.

import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  CONFIG_DIR_NAME,
  loadProjectContextFiles as piLoadProjectContextFiles,
  loadSkills as piLoadSkills,
  parseFrontmatter as piParseFrontmatter,
} from "@earendil-works/pi-coding-agent";
import type {
  ContextFileRef,
  DefinitionSource,
  SkillRef,
} from "@jszaday/pelegate/ports/definitions";
import type { Settings } from "@jszaday/pelegate/settings/schema";

export interface PiDefinitionSourceOptions {
  /** Directory holding the bundled definitions (`src/definitions/agents`). */
  bundledRoot: string;
  /** pi's agent directory (`getAgentDir()`), passed in by the root. */
  agentDir: string;
  /** Whether the project at `cwd` is trusted; untrusted projects contribute no definitions. */
  isProjectTrusted(cwd: string): boolean;
  /** Whether the skills of `<cwd>/.pi` may resolve; defaults to `isProjectTrusted`. */
  trustsSkills?(cwd: string): boolean;
  getSettings(): Pick<Settings, "delegation">;
  /** Test seams; default to pi's own loaders and `git`. */
  deps?: {
    loadSkills?: typeof piLoadSkills;
    loadProjectContextFiles?: typeof piLoadProjectContextFiles;
    gitShowCdup?(cwd: string, timeoutMs: number): Promise<string>;
  };
}

export interface PiDefinitionSource extends DefinitionSource {
  /** herdsman's old user-global location, searched below pelegate's own. */
  legacyGlobalRoots(): string[];
  /** pi's own frontmatter parser, for `createDefinitionCatalog({ parseFrontmatter })`. */
  parseFrontmatter: typeof piParseFrontmatter;
  loadContextFiles(cwd: string): Promise<ContextFileRef[]>;
}

const PELEGATE_DIR = "pelegate";
const AGENTS_DIR = "agents";

function gitShowCdup(cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolveCdup, reject) => {
    execFile(
      "git",
      ["rev-parse", "--show-cdup"],
      {
        cwd,
        env: { ...process.env, LC_ALL: "C" },
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) return resolveCdup(stdout);
        const failure = error as NodeJS.ErrnoException & { code?: string | number };
        // Not a repository, or no git installed: the working directory is the project root.
        if (failure.code === "ENOENT" || /not a git repository/u.test(String(stderr)))
          return resolveCdup("");
        reject(
          new Error(
            `Cannot resolve the project root of ${cwd}: ${String(stderr).trim() || failure.message}. Check that git works in that directory, or raise delegation.definitionContextGitTimeoutMs.`,
            { cause: error },
          ),
        );
      },
    );
  });
}

const within = (directory: string, root: string): boolean => {
  const rel = relative(root, directory);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

export function createPiDefinitionSource(options: PiDefinitionSourceOptions): PiDefinitionSource {
  const { agentDir } = options;
  const loadSkills = options.deps?.loadSkills ?? piLoadSkills;
  const loadContext = options.deps?.loadProjectContextFiles ?? piLoadProjectContextFiles;
  const cdup = options.deps?.gitShowCdup ?? gitShowCdup;

  return {
    roots(cwd) {
      return {
        builtin: options.bundledRoot,
        global: join(agentDir, PELEGATE_DIR, AGENTS_DIR),
        ...(options.isProjectTrusted(cwd)
          ? { project: join(cwd, CONFIG_DIR_NAME, PELEGATE_DIR, AGENTS_DIR) }
          : {}),
      };
    },

    parseFrontmatter: piParseFrontmatter,

    legacyGlobalRoots() {
      return [join(agentDir, AGENTS_DIR)];
    },

    async resolveSkills(names, cwd): Promise<SkillRef[]> {
      if (!names.length) return [];
      // pi's loader reads the project's skills whatever the trust, so it is asked for the agent
      // dir's alone where the project is not trusted.
      const trusted = (options.trustsSkills ?? options.isProjectTrusted)(cwd);
      const { skills } = loadSkills({
        cwd,
        agentDir,
        skillPaths: trusted ? [] : [join(agentDir, "skills")],
        includeDefaults: trusted,
      });
      const byName = new Map(skills.map((skill) => [skill.name, skill]));
      const out: SkillRef[] = [];
      for (const name of names) {
        const skill = byName.get(name);
        if (skill) out.push({ name, path: skill.filePath });
      }
      return out;
    },

    async loadContextFiles(cwd) {
      const files = loadContext({ cwd, agentDir });
      const canonicalCwd = await realpath(cwd);
      const timeout = options.getSettings().delegation.definitionContextGitTimeoutMs;
      const up = (await cdup(canonicalCwd, timeout)).replace(/\r?\n$/u, "");
      const boundary = await realpath(resolve(canonicalCwd, up || "."));
      const out: ContextFileRef[] = [];
      for (const { path } of files) {
        const directory = dirname(path);
        if (resolve(directory) === resolve(agentDir)) out.push({ path, kind: "global" });
        else
          out.push({
            path,
            kind: within(await realpath(directory), boundary) ? "project" : "ancestor",
          });
      }
      return out;
    },
  };
}
