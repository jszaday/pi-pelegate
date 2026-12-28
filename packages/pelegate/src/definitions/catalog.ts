// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: async discovery over injected search roots (bundled < global < project), skipped-file warnings instead of throws, launch plans with disposable prompt files.

import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type {
  AgentDefinition,
  ContextFileRef,
  DefinitionCatalog,
  DefinitionFrontmatter,
  DefinitionListing,
  DefinitionOrigin,
  DefinitionSource,
  Harness,
  LaunchPlan,
  LaunchPlanOptions,
  OwnerTools,
} from "../ports/definitions.ts";
import type { Settings } from "../settings/schema.ts";
import {
  approvalToolNames,
  approvalWildcardProblem,
  asLeaf,
  bodyModeOf,
  composeFrontmatter,
  composeRemovals,
  contextInheritance,
  definitionDelegationEnabled,
  definitionEnabled,
  expandApprovalTools,
  isThinkingLevel,
  mergeBody,
  unknownFrontmatterFields,
  validateFrontmatter,
  withDefaults,
} from "./agent-definitions.ts";
import { claudeDefinitionProblems, claudeInheritedModel } from "./claude-launch-args.ts";
import { definitionLaunchArgs, piDefinitionProblems } from "./launch-args.ts";
import { assertModelOverrideAllowed } from "./model-overrides.ts";
import { translateNeutral } from "./neutral-definitions.ts";
import { piToolRemovals } from "./pi-tool-removals.ts";

const BODY_FILE_REFERENCE =
  sep === "\\"
    ? /^[ \t]*@((?:[\\/]|~[\\/]|\.{1,2}[\\/]|[A-Za-z]:[\\/]|\\\\).+?)[ \t]*$/gmu
    : /^[ \t]*@((?:\/|~\/|\.\.?\/).+?)[ \t]*$/gmu;
const PRIVATE_DIR_MODE = 0o700; // pelegate-protocol: prompt files must be readable by the owner only
const PRIVATE_FILE_MODE = 0o600; // pelegate-protocol: prompt files must be readable by the owner only
const HOME_PREFIX = /^~[\\/]/u;

/** Splits a definition file into YAML frontmatter and body; throws on malformed YAML. */
export type FrontmatterParser = (content: string) => {
  frontmatter: Record<string, unknown>;
  body: string;
};

export interface DefinitionCatalogOptions {
  source: DefinitionSource;
  /** pi's own parser, passed in by the root (definitions/ may not import pi). */
  parseFrontmatter: FrontmatterParser;
  getSettings(): Pick<Settings, "delegation"> & Partial<Pick<Settings, "tools">>;
  /** Extra user-global roots below `source.roots().global` in precedence (e.g. herdsman's old location). */
  extraGlobalRoots?(cwd: string): readonly string[];
  /** Context files visible from a cwd; used when a definition inherits only part of them. */
  loadContextFiles?(cwd: string): Promise<readonly ContextFileRef[]>;
  /** Tools the policy of `definition` may never remove (the child's own pelegate tools). */
  requiredTools?(definition: AgentDefinition): readonly string[];
  /** The launching owner's tools, for `approvalTools: ["*"]`; absent when they cannot be listed. */
  ownerTools?(): OwnerTools;
  /** Where private prompt files are created. Defaults to the OS temp directory. */
  tempRoot?: string;
}

interface Layer {
  origin: DefinitionOrigin;
  root: string;
}

function resolveBodyFileReferences(body: string, definitionPath: string): string {
  return body.replace(BODY_FILE_REFERENCE, (_match, input: string) => {
    const expanded = HOME_PREFIX.test(input)
      ? resolve(homedir(), input.replace(HOME_PREFIX, ""))
      : input;
    return `@${isAbsolute(expanded) ? expanded : resolve(dirname(definitionPath), expanded)}`;
  });
}

/** The definition files under `root`, in the order they are read. */
export async function definitionFiles(root: string): Promise<string[]> {
  return (await markdownFiles(root)).sort().filter((path) => !path.endsWith(".example.md"));
}

async function markdownFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) out.push(...(await markdownFiles(path)));
    // Dotfile managers deploy definitions as symlinks; reading follows them.
    else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".md"))
      out.push(path);
  }
  return out;
}

const skipped = (path: string, cause: string) =>
  `${cause}. ${path} was skipped; fix the file or remove it to silence this warning.`;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createDefinitionCatalog(options: DefinitionCatalogOptions): DefinitionCatalog {
  const { source } = options;

  async function readLayer(
    layer: Layer,
    maxFileBytes: number,
    warnings: string[],
    signal?: AbortSignal,
  ): Promise<AgentDefinition[]> {
    let info;
    try {
      info = await stat(layer.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      warnings.push(
        `Cannot read definition directory ${layer.root}: ${errorText(error)}. Check its permissions.`,
      );
      return [];
    }
    if (!info.isDirectory()) {
      warnings.push(
        `Definition path ${layer.root} is not a directory. Remove it or replace it with a directory of .md files.`,
      );
      return [];
    }
    const found = new Map<string, AgentDefinition>();
    for (const path of await definitionFiles(layer.root)) {
      signal?.throwIfAborted();
      try {
        const fileInfo = await stat(path);
        if (fileInfo.size > maxFileBytes)
          throw new Error(
            `definition file is ${fileInfo.size} bytes, over delegation.definitionFileMaxBytes (${maxFileBytes})`,
          );
        const parsed = options.parseFrontmatter(await readFile(path, "utf8"));
        const frontmatter = parsed.frontmatter as DefinitionFrontmatter;
        if (frontmatter === null || typeof frontmatter !== "object" || Array.isArray(frontmatter))
          throw new Error(
            "frontmatter must be a YAML mapping. Write `key: value` lines between the --- fences",
          );
        validateFrontmatter(frontmatter, path, { allowBodyMode: true });
        const name = frontmatter.name as string;
        const earlier = found.get(name);
        if (earlier) {
          warnings.push(
            skipped(
              path,
              `Definition ${JSON.stringify(name)} is already defined by ${earlier.path} in the same directory`,
            ),
          );
          continue;
        }
        const unknown = unknownFrontmatterFields(frontmatter);
        if (unknown.length)
          warnings.push(
            `${path}: unknown frontmatter field(s) ${unknown.join(", ")} are kept but have no effect. Check the spelling or remove them.`,
          );
        found.set(name, {
          name,
          path,
          origin: layer.origin,
          frontmatter,
          body: resolveBodyFileReferences(parsed.body, path),
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        warnings.push(skipped(path, errorText(error)));
      }
    }
    return [...found.values()];
  }

  function overlay(
    definitions: Map<string, AgentDefinition>,
    layer: readonly AgentDefinition[],
    warnings: string[],
  ): void {
    for (const definition of layer) {
      try {
        const base = definitions.get(definition.name);
        const { bodyMode: _bodyMode, ...overrideFrontmatter } = definition.frontmatter;
        const effective: AgentDefinition = {
          name: definition.name,
          path: definition.path,
          origin: definition.origin,
          frontmatter: composeFrontmatter(
            base?.frontmatter,
            base ? overrideFrontmatter : definition.frontmatter,
            definition.name,
          ),
          removals: composeRemovals(base, overrideFrontmatter),
          body: base
            ? mergeBody(base.body, definition.body, bodyModeOf(definition.frontmatter))
            : definition.body,
        };
        validateFrontmatter(effective.frontmatter, definition.path);
        definitions.set(effective.name, effective);
      } catch (error) {
        warnings.push(skipped(definition.path, errorText(error)));
      }
    }
  }

  /** For judging removals; an owner that cannot list its tools only loses that check. */
  function ownerToolNames(): readonly string[] | undefined {
    try {
      return options.ownerTools?.().held;
    } catch {
      return undefined;
    }
  }

  async function list(cwd: string, signal?: AbortSignal): Promise<DefinitionListing> {
    const maxFile = options.getSettings().delegation.definitionFileMaxBytes;
    const roots = source.roots(cwd);
    const layers: Layer[] = [
      { origin: "builtin", root: roots.builtin },
      ...(options.extraGlobalRoots?.(cwd) ?? []).map((root) => ({
        origin: "global" as const,
        root,
      })),
      { origin: "global", root: roots.global },
      ...(roots.project ? [{ origin: "project" as const, root: roots.project }] : []),
    ];
    const warnings: string[] = [];
    const definitions = new Map<string, AgentDefinition>();
    for (const layer of layers)
      overlay(definitions, await readLayer(layer, maxFile, warnings, signal), warnings);
    const effective = [...definitions.values()]
      .map(withDefaults)
      .sort((left, right) => left.name.localeCompare(right.name));
    const names = new Set(effective.map((definition) => definition.name));
    // A warning, not an invalid definition: an overlay skipped as invalid would run its base.
    for (const definition of effective) {
      const problem = approvalWildcardProblem(definition);
      if (problem) warnings.push(`${definition.path}: ${problem} Launching it will fail.`);
    }
    const namePrefix = options.getSettings().tools?.namePrefix;
    // What the harness would run, for both harnesses of a neutral definition. One that breaks a
    // rule of its own on every harness gets those warnings only.
    const refused = new Set<AgentDefinition>();
    const runsOn = new Map<AgentDefinition, Set<Harness>>();
    const runnable = effective.filter(definitionEnabled).flatMap((source) => {
      const declared = source.frontmatter.harness;
      const harnesses: readonly Harness[] = declared === "any" ? ["pi", "claude"] : [declared];
      const tiers = options.getSettings().delegation.piModelTiers;
      const translated = harnesses.map((harness) => ({
        harness,
        translation: translateNeutral(source, harness, namePrefix, { tiers }),
      }));
      const failed = translated.flatMap(({ harness, translation }) =>
        "problems" in translation ? [{ harness, problems: translation.problems }] : [],
      );
      if (failed.length === translated.length) {
        refused.add(source);
        for (const problem of new Set(failed.flatMap(({ problems }) => problems)))
          warnings.push(`${source.path}: ${problem} Launching it will fail.`);
        return [];
      }
      // A rule of one harness only, such as a tier without an entry on pi.
      const overrides = options.getSettings().delegation.allowAgentModelOverrides;
      for (const { harness, problems } of failed) {
        // A call's model supersedes a tier without an entry; no other rule depends on it.
        const chosen = overrides
          ? translateNeutral(source, harness, namePrefix, { tiers, chosen: true })
          : undefined;
        const unless = chosen && "definition" in chosen ? ", unless the call names a model" : "";
        for (const problem of problems)
          warnings.push(
            `${source.path}: ${problem} Launching it on ${harness} will fail${unless}.`,
          );
      }
      const out = translated.flatMap(({ harness, translation }) =>
        "definition" in translation
          ? [
              {
                source,
                harness,
                definition: translation.definition,
                // Named in a warning only where the file alone does not say which harness is meant.
                on: declared === "any" ? ` on ${harness}` : "",
              },
            ]
          : [],
      );
      if (declared === "any") runsOn.set(source, new Set(out.map((entry) => entry.harness)));
      return out;
    });
    type Runnable = (typeof runnable)[number];
    const report = (entry: Runnable, problems: string[], always: ReadonlySet<string>) => {
      if (problems.length > 0) runsOn.get(entry.source)?.delete(entry.harness);
      for (const problem of problems)
        warnings.push(
          `${entry.source.path}: ${problem} Launching it${entry.on} ${always.has(problem) ? "will fail" : "will fail, except at delegation.maxAgentDepth"}.`,
        );
    };
    for (const entry of runnable) {
      const problems = (judged: AgentDefinition) =>
        claudeDefinitionProblems(judged, options.requiredTools?.(judged) ?? []);
      // At the depth limit the agent runs as a leaf, without `agents` or delegate_agent, and
      // their problems are gone.
      report(entry, problems(entry.definition), new Set(problems(asLeaf(entry.definition))));
    }
    for (const entry of runnable) {
      const judge = (judged: AgentDefinition) =>
        piToolRemovals(judged, options.requiredTools?.(judged) ?? [], {
          ...(namePrefix === undefined ? {} : { namePrefix }),
          ownerTools: ownerToolNames,
        });
      const { problems, warnings: unknown } = judge(entry.definition);
      report(entry, problems, new Set(judge(asLeaf(entry.definition)).problems));
      warnings.push(...unknown.map((warning) => `${entry.source.path}: ${warning}`));
    }
    for (const entry of runnable) {
      const problems = piDefinitionProblems(entry.definition);
      report(entry, problems, new Set(problems));
    }
    for (const definition of effective.filter(definitionEnabled)) {
      const { agents, noTools, tools, excludeTools } = definition.frontmatter;
      const by = noTools === true ? "noTools" : tools?.length === 0 ? "tools: []" : undefined;
      // Excluding the tool by name is a choice; these two take it away along the way.
      if (
        by &&
        agents?.length &&
        !excludeTools?.includes("delegate_agent") &&
        !refused.has(definition)
      )
        if (!definitionDelegationEnabled(definition))
          warnings.push(
            `${definition.path}: agent ${definition.name} lists agents, but ${by} takes delegation away, so it cannot start them. Add delegate_agent to tools, or remove agents.`,
          );
    }
    for (const definition of effective)
      for (const reference of definition.frontmatter.agents ?? [])
        if (!names.has(reference))
          warnings.push(
            `Agent ${definition.name} (${definition.path}) lists agents entry ${JSON.stringify(reference)}, which no definition provides; delegating to it will fail. Add that definition or remove the entry.`,
          );
    const listed = effective.map((definition) => {
      const harnesses = runsOn.get(definition);
      return harnesses ? { ...definition, runsOn: [...harnesses] } : definition;
    });
    return { definitions: listed, warnings };
  }

  async function get(name: string, cwd: string, signal?: AbortSignal) {
    const { definitions } = await list(cwd, signal);
    return definitions.find(
      (definition) => definition.name === name && definitionEnabled(definition),
    );
  }

  async function expandBodyFiles(body: string, maxBytes: number): Promise<string> {
    const matches = [...body.matchAll(BODY_FILE_REFERENCE)];
    if (!matches.length) return body;
    let out = "";
    let cursor = 0;
    for (const match of matches) {
      const path = match[1]!;
      let text: string;
      try {
        const info = await stat(path);
        if (!info.isFile()) throw new Error("not a regular file");
        if (info.size > maxBytes)
          throw new Error(
            `file is ${info.size} bytes, over delegation.definitionBodyFileMaxBytes (${maxBytes})`,
          );
        const buffer = await readFile(path);
        if (buffer.includes(0)) throw new Error("binary content");
        text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      } catch (error) {
        throw new Error(
          `Cannot include ${path} referenced by the definition body: ${errorText(error)}. Fix the @path line in the definition or create the file.`,
          { cause: error },
        );
      }
      out += body.slice(cursor, match.index) + text;
      cursor = match.index + match[0].length;
    }
    return out + body.slice(cursor);
  }

  async function plan(requested: AgentDefinition, request: LaunchPlanOptions): Promise<LaunchPlan> {
    const requiredTools = options.requiredTools?.(requested) ?? [];
    // From here on only exact names: the arguments and the plan's approvalTools share this list.
    const { definition, expansion } = expandApprovalTools(requested, {
      ownerTools: () => options.ownerTools?.(),
      requiredTools,
    });
    const { delegation, tools: toolSettings } = options.getSettings();
    const namePrefix = toolSettings?.namePrefix;
    if (request.model !== undefined) assertModelOverrideAllowed(request.model, delegation);
    if (request.thinking !== undefined && !isThinkingLevel(request.thinking))
      throw new Error(
        `Thinking level ${JSON.stringify(request.thinking)} is not valid. Use one of off, minimal, low, medium, high, xhigh, max.`,
      );
    const skillNames =
      definition.frontmatter.harness === "claude" ? [] : (definition.frontmatter.skills ?? []);
    const skillRefs = skillNames.length ? await source.resolveSkills(skillNames, request.cwd) : [];
    const resolved = new Set(skillRefs.map((skill) => skill.name));
    const missingSkills = skillNames.filter((name) => !resolved.has(name));
    if (missingSkills.length)
      throw new Error(
        `Agent ${definition.name} lists skills pi cannot find: ${missingSkills.join(", ")}. Install them or remove them from the definition's skills.`,
      );
    const body = definition.body
      ? await expandBodyFiles(definition.body, delegation.definitionBodyFileMaxBytes)
      : "";
    const inheritance = contextInheritance(definition);
    const partial = !(inheritance.global && inheritance.ancestor && inheritance.project);
    const contextFiles =
      partial && options.loadContextFiles ? await options.loadContextFiles(request.cwd) : undefined;

    const claude = definition.frontmatter.harness === "claude";
    let dir: string | undefined;
    const dispose = async () => {
      const target = dir;
      dir = undefined;
      if (target) await rm(target, { recursive: true, force: true });
    };
    try {
      let bodyPromptPath: string | undefined;
      if (body && !claude) {
        const root = options.tempRoot ?? tmpdir();
        await mkdir(root, { recursive: true });
        dir = await mkdtemp(join(root, "pelegate-def-"));
        await chmod(dir, PRIVATE_DIR_MODE);
        bodyPromptPath = join(dir, "body.md");
        await writeFile(bodyPromptPath, body, {
          encoding: "utf8",
          mode: PRIVATE_FILE_MODE,
          flag: "wx",
        });
      }
      const args = definitionLaunchArgs(definition, {
        ...(request.model === undefined ? {} : { model: request.model }),
        ...(request.thinking === undefined ? {} : { thinking: request.thinking }),
        ...(bodyPromptPath === undefined ? {} : { bodyPromptPath }),
        ...(claude ? { bodyPrompt: body } : {}),
        ...(contextFiles === undefined ? {} : { contextFiles }),
        skillPaths: skillRefs.map((skill) => skill.path),
        requiredTools,
        ...(namePrefix === undefined ? {} : { namePrefix }),
        ownerTools: ownerToolNames,
      });
      const { warnings } = piToolRemovals(definition, requiredTools, {
        ...(namePrefix === undefined ? {} : { namePrefix }),
        ownerTools: ownerToolNames,
      });
      return {
        args,
        ...(warnings.length ? { warnings } : {}),
        approvalTools: approvalToolNames(definition.frontmatter),
        ...(definition.extraTools ? { extraTools: [...definition.extraTools] } : {}),
        ...(expansion === undefined ? {} : { approvalExpansion: expansion }),
        ...(claude ? { inheritedModel: claudeInheritedModel } : {}),
        dispose,
      };
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  return { list, get, plan };
}
