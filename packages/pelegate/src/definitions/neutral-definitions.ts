// `harness: any` definitions (#472): the rules they must meet, and their translation into a
// definition of one harness. Nothing after the translation reads `any`.

import type {
  AgentDefinition,
  DefinitionFrontmatter,
  Harness,
  TierChoice,
  Translation,
} from "../ports/definitions.ts";
import {
  APPROVAL_WILDCARD,
  approvalToolNames,
  configuredModel,
  DELEGATION_TOOL,
  definitionDelegationEnabled,
  EXTRA_TOOL_FIELDS,
  isPluginEntry,
  isArrayModifier,
  normalizedToolNames,
  PELEGATE_TOOLS,
  removedToolNames,
  VALID_THINKING_LEVELS,
} from "./agent-definitions.ts";
import { MODEL_TIERS } from "../settings/sections/delegation.ts";
// The shared names: pi's, each mapped to the Claude Code tool with the same kind of access.
import { CLAUDE_TOOLS, INTERACTIVE_TOOLS, PI_TOOLS as SHARED_TOOLS } from "./claude-launch-args.ts";

export { SHARED_TOOLS };

/** pi's tools that a neutral definition may not name: why, and what to write instead. */
export const NOT_SHARED_TOOLS: ReadonlyMap<string, { why: string; instead: string }> = new Map(
  (
    [
      [
        "ls",
        "Claude Code has no such tool",
        "Write find, which lists files, add ls to piTools, or remove ls",
      ],
      ["powershell", "bash is the only shared shell", "Write bash, or remove powershell"],
      ["codemode", "Claude Code's counterpart does not give the same access", "Remove it"],
      ["tool_search", "Claude Code's counterpart does not give the same access", "Remove it"],
      ["list_mcp_resources", "pelegate gives a Claude Code child no MCP server", "Remove it"],
      [
        "list_mcp_resource_templates",
        "pelegate gives a Claude Code child no MCP server",
        "Remove it",
      ],
      ["read_mcp_resource", "pelegate gives a Claude Code child no MCP server", "Remove it"],
    ] as const
  ).map(([name, why, instead]) => [name, { why, instead }]),
);

export { MODEL_TIERS };

const SHARED_NAMES = [...SHARED_TOOLS.keys()].join(", ");
const PROVIDER_MODEL = /^[^/\s]+\/[^\s]+$/u;
const THINKING_SUFFIX = new RegExp(`:(?:${VALID_THINKING_LEVELS.join("|")})$`, "u");

type ListField = "tools" | "excludeTools" | "approvalTools";
const LIST_FIELDS: readonly ListField[] = ["tools", "excludeTools", "approvalTools"];

/**
 * Why `name` may not be listed in `field`, else undefined. `removal` says that the entry takes
 * the tool away (`excludeTools`, or a "-" edit), so the fix never grants another tool.
 */
function nameProblem(field: ListField, name: string, removal: boolean): string | undefined {
  if (SHARED_TOOLS.has(name)) return undefined;
  if (name === DELEGATION_TOOL && field !== "approvalTools") return undefined;
  const quoted = JSON.stringify(name);
  if (name === APPROVAL_WILDCARD && field === "approvalTools")
    return removal
      ? `"-*" edits "*", which is refused here. Drop -*.`
      : `"*" stands for every tool the owner holds, under the owner's own names. Name the tools instead, from ${SHARED_NAMES}.`;
  if (name.includes("*")) return `${quoted} is a wildcard. Name each tool, from ${SHARED_NAMES}.`;
  if (name.includes(",")) return `${quoted} holds several names. Write one name per entry.`;
  const refused = `${quoted} is not a shared tool name`;
  const other = NOT_SHARED_TOOLS.get(name);
  if (other !== undefined)
    return `${refused}: ${other.why}. ${removal ? "Remove that entry" : other.instead}.`;
  const near = [...SHARED_TOOLS].find((pair) =>
    pair.some((known) => known.toLowerCase() === name.toLowerCase()),
  )?.[0];
  if (near !== undefined) return `${refused}. Write ${near}, or remove that entry.`;
  return removal
    ? `${refused}. Remove that entry.`
    : `${refused}. Use one of ${SHARED_NAMES}, or remove it.`;
}

/** Every name a list and its edits mention, sign removed, and whether it only takes a tool away. */
function listedNames(definition: AgentDefinition, field: ListField): Map<string, boolean> {
  const names = new Map<string, boolean>();
  for (const entry of (definition.frontmatter[field] ?? []).map((raw) => raw.trim())) {
    const name = isArrayModifier(entry) ? entry.slice(1).trim() : entry;
    const removal = field === "excludeTools" || entry.startsWith("-");
    names.set(name, removal && (names.get(name) ?? true));
  }
  for (const edit of definition.removals ?? [])
    if (edit.field === field && !names.has(edit.name)) names.set(edit.name, true);
  return names;
}

type ExtraField = (typeof EXTRA_TOOL_FIELDS)[number];

/** What takes away with `bash`: each harness's other shells. */
const OTHER_SHELLS: Record<Harness, readonly string[]> = {
  pi: ["powershell"],
  claude: ["PowerShell", "Monitor"],
};
const OWN_MCP_PREFIX = "mcp__pelegate__";
const NOT_EXACT = /^[+-]|[*,\s]/u;

/** The extra tools of one harness; a value that is not a list of names counts as none. */
function extraNames(definition: AgentDefinition, field: ExtraField): string[] {
  const value: unknown = definition.frontmatter[field];
  if (!Array.isArray(value)) return [];
  return [
    ...new Set((value as unknown[]).filter((v) => typeof v === "string").map((v) => v.trim())),
  ];
}

/** Why `name` may not be an extra tool in `field`, else undefined. */
function extraNameProblem(field: ExtraField, name: string, namePrefix: string): string | undefined {
  const quoted = JSON.stringify(name);
  if (name.includes("*")) return `${quoted} is a wildcard. Name each tool exactly.`;
  if (NOT_EXACT.test(name))
    return `${quoted} is not one exact tool name. Write one name per entry, without commas or spaces.`;
  const lower = name.toLowerCase();
  const shared = [...SHARED_TOOLS].find((pair) =>
    pair.some((each) => each.toLowerCase() === lower),
  );
  if (shared)
    return `${quoted} is the shared tool ${shared[0]}, which both harnesses have. Write ${shared[0]} in tools instead.`;
  const own = PELEGATE_TOOLS.flatMap((tool) => removedToolNames(tool, namePrefix));
  if (lower.startsWith(OWN_MCP_PREFIX) || own.some((tool) => tool.toLowerCase() === lower))
    return `${quoted} is pelegate's own tool, which pelegate grants by itself. Remove it.`;
  if (field === "claudeTools" && INTERACTIVE_TOOLS.includes(name))
    return `${quoted} waits for a person, and nobody answers in a delegated session. Remove it; the agent asks its owner with await_owner.`;
  if (field === "claudeTools" && !CLAUDE_TOOLS.includes(name)) {
    const near = CLAUDE_TOOLS.find((tool) => tool.toLowerCase() === lower);
    return `${quoted} is not a Claude Code tool pelegate knows. ${near ? `Write ${near}, or remove it.` : "Use a Claude Code tool name such as WebFetch, spelled exactly, or remove it."}`;
  }
  return undefined;
}

/** A `plugins` value that is not a list of ids, on either harness. */
function pluginProblems({ frontmatter }: AgentDefinition): ["plugins", string][] {
  const value: unknown = frontmatter.plugins;
  if (value === undefined) return [];
  if (!Array.isArray(value) || (value as unknown[]).some((v) => typeof v !== "string"))
    return [
      ["plugins", "it must be a list of plugin ids, such as [name@marketplace]. Fix or remove it."],
    ];
  return (value as string[])
    .filter((entry) => !isPluginEntry(entry))
    .map((entry) => [
      "plugins",
      `${JSON.stringify(entry)} is not a plugin id. Write name@marketplace, one per entry, as \`claude plugin list --json\` prints it.`,
    ]);
}

/** Every rule `piTools`, `claudeTools` and `plugins` break, on either harness. */
function extraProblems(
  definition: AgentDefinition,
  namePrefix: string,
): [ExtraField | "plugins", string][] {
  const problems: [ExtraField | "plugins", string][] = [...pluginProblems(definition)];
  const pinned = definition.frontmatter.harness !== "any";
  for (const { field, name, matched } of definition.removals ?? []) {
    if (matched || (field !== "piTools" && field !== "claudeTools" && field !== "plugins"))
      continue;
    const kept = field === "plugins" ? "plugin on" : "tool granted";
    problems.push([
      field,
      `${JSON.stringify(`-${name}`)} removes nothing, so a misspelled name would leave the ${kept}. Spell it as the definition it edits does, or remove the entry.`,
    ]);
  }
  for (const field of EXTRA_TOOL_FIELDS) {
    const value: unknown = definition.frontmatter[field];
    if (value === undefined) continue;
    if (
      !Array.isArray(value) ||
      (value as unknown[]).some((v) => typeof v !== "string" || v.trim() === "")
    )
      problems.push([field, "it must be a list of tool names, such as [name]. Fix or remove it."]);
    else if (pinned && value.length > 0)
      problems.push([
        field,
        `it is read only with harness any. Remove it, write ${field}: [] to drop an inherited list, or set harness: any.`,
      ]);
    else
      for (const name of extraNames(definition, field)) {
        const problem = extraNameProblem(field, name, namePrefix);
        if (problem !== undefined) problems.push([field, problem]);
      }
  }
  if (
    !pinned &&
    extraNames(definition, "piTools").includes("powershell") &&
    approvalToolNames(definition.frontmatter).includes("bash")
  )
    problems.push([
      "piTools",
      "powershell is a shell, and bash needs approval here, so it would run commands without one. Remove powershell from piTools, or remove bash from approvalTools.",
    ]);
  return problems;
}

/** Whether the definition takes `bash` away, rather than only leaving it out of its list. */
const takesBashAway = ({ frontmatter, removals = [] }: AgentDefinition): boolean =>
  normalizedToolNames(frontmatter.excludeTools).includes("bash") ||
  removals.some(({ field, name }) => field === "tools" && name === "bash");

function neutralProblems(definition: AgentDefinition, namePrefix: string): string[] {
  const { frontmatter } = definition;
  const problems: string[] = [];
  const refuse = (field: string, reason: string) =>
    problems.push(`agent ${definition.name} field ${field} (harness any): ${reason}`);

  if (frontmatter.tools === undefined)
    refuse(
      "tools",
      `it is required, because each harness has its own default set. List the tools by plain name from ${SHARED_NAMES}, or write tools: [] for none.`,
    );
  else if (frontmatter.tools.some((entry) => isArrayModifier(entry.trim())))
    refuse(
      "tools",
      `"+name" and "-name" entries need a list beneath them to edit. List the tools by plain name from ${SHARED_NAMES}.`,
    );
  for (const field of ["noTools", "noBuiltinTools"] as const)
    if (frontmatter[field] === true)
      refuse(field, "it is not read for harness any. Remove it and list the tools in tools.");
  for (const field of LIST_FIELDS)
    for (const [name, removal] of listedNames(definition, field)) {
      const problem = nameProblem(field, name, removal);
      if (problem !== undefined) refuse(field, problem);
    }
  const model = configuredModel(frontmatter);
  if (model !== undefined && !MODEL_TIERS.includes(model) && !isProviderModel(model))
    refuse(
      "model",
      `${JSON.stringify(model)} is neither a tier word (${MODEL_TIERS.join(", ")}) nor of the form provider/id without a thinking ending. Write a tier word, or for example anthropic/<model id>, and set thinking separately.`,
    );
  for (const [field, reason] of extraProblems(definition, namePrefix)) refuse(field, reason);
  return problems;
}

const isProviderModel = (model: string): boolean =>
  PROVIDER_MODEL.test(model) && !THINKING_SUFFIX.test(model);

/** The pi model that the tier `word` stands for, or why there is none. */
function piTierModel(
  word: string,
  { tiers = [], kept }: TierChoice,
): { model: string } | { problem: string } {
  if (kept?.tier === word) return { model: kept.model };
  const entry = tiers.filter((each) => each.split("=")[0]!.trim() === word).at(-1);
  const fix = "in your global (not project) pelegate settings";
  if (entry === undefined)
    return {
      problem: `${JSON.stringify(word)} is a tier word, and delegation.piModelTiers has no entry for it, so pi has no model to run. Add "${word}=<provider>/<model id>" to delegation.piModelTiers ${fix}.`,
    };
  const model = entry.slice(entry.indexOf("=") + 1).trim();
  if (!entry.includes("=") || !isProviderModel(model))
    return {
      problem: `the delegation.piModelTiers entry ${JSON.stringify(entry)} is not of the form ${word}=<provider>/<model id> without a thinking ending. Fix it ${fix}.`,
    };
  return { model };
}

/** A list entry with a shared name replaced by Claude Code's, its "+" or "-" kept. */
function claudeEntry(raw: string): string {
  const entry = raw.trim();
  const sign = isArrayModifier(entry) ? entry.slice(0, 1) : "";
  const name = entry.slice(sign.length).trim();
  return `${sign}${SHARED_TOOLS.get(name) ?? name}`;
}

/** The names and defaults of a neutral definition as a Claude Code definition states them. */
function forClaude(definition: AgentDefinition, frontmatter: DefinitionFrontmatter) {
  const lists: Partial<DefinitionFrontmatter> = {};
  for (const field of LIST_FIELDS) {
    const entries = frontmatter[field];
    if (entries !== undefined) lists[field] = entries.map(claudeEntry);
  }
  // Removals keep the shared names: Claude Code's rules read either spelling.
  return {
    ...definition,
    frontmatter: {
      ...frontmatter,
      ...lists,
      // Silent about skills means none, as on pi; Claude Code would find the user's.
      noSkills: frontmatter.noSkills ?? frontmatter.inheritSkills !== true,
    },
  };
}

/**
 * The definition as `harness` runs it, or every rule it breaks. A definition of one harness is
 * returned as it is. The delegation decision is taken here, from the composed definition and before
 * the harness's extra tools are added, so that none of them can change it: a child that may not
 * delegate loses `agents`.
 */
export function translateNeutral(
  definition: AgentDefinition,
  harness: Harness,
  namePrefix = "",
  choice: TierChoice = {},
): Translation {
  if (definition.frontmatter.harness !== "any") {
    const problems = extraProblems(definition, namePrefix).map(
      ([field, reason]) => `agent ${definition.name} field ${field}: ${reason}`,
    );
    return problems.length > 0 ? { problems } : { definition };
  }
  const problems = neutralProblems(definition, namePrefix);
  const model = configuredModel(definition.frontmatter);
  // Claude Code takes a tier word as it is, its own alias; pi never gets one.
  const word =
    harness === "pi" && model !== undefined && MODEL_TIERS.includes(model) ? model : undefined;
  const tier = word === undefined ? undefined : piTierModel(word, choice);
  if (tier && "problem" in tier && !choice.chosen)
    problems.push(`agent ${definition.name} field model (harness any): ${tier.problem}`);
  if (problems.length > 0) return { problems };
  // `plugins` is Claude Code's alone: on pi a neutral definition's list is ignored.
  const {
    agents,
    plugins,
    piTools: _pi,
    claudeTools: _claude,
    ...frontmatter
  } = definition.frontmatter;
  const chosen: DefinitionFrontmatter = {
    ...frontmatter,
    harness,
    ...(plugins !== undefined && harness === "claude" ? { plugins } : {}),
    ...(agents !== undefined && definitionDelegationEnabled(definition) ? { agents } : {}),
  };
  if (tier && "model" in tier) chosen.model = tier.model;
  // Another model was chosen and this one has no entry: it must not reach pi.
  else if (tier) delete chosen.model;
  const shells = takesBashAway(definition) ? OTHER_SHELLS[harness] : [];
  const extras = extraNames(definition, harness === "claude" ? "claudeTools" : "piTools").filter(
    (name) => !shells.includes(name),
  );
  const withExtras = (translated: DefinitionFrontmatter): DefinitionFrontmatter =>
    extras.length > 0
      ? { ...translated, tools: [...new Set([...(translated.tools ?? []), ...extras])] }
      : translated;
  if (harness !== "claude")
    return {
      definition: {
        ...definition,
        frontmatter: withExtras(chosen),
        ...(extras.length > 0 ? { extraTools: extras } : {}),
        ...(tier && "model" in tier ? { modelTier: word! } : {}),
      },
    };
  const claude = forClaude(definition, chosen);
  const translated = { ...claude, frontmatter: withExtras(claude.frontmatter) };
  // Claude Code is told not to use delegate_agent too, which `agents` alone would ask for.
  const dropped = (agents?.length ?? 0) > 0 && chosen.agents === undefined;
  return { definition: dropped ? { ...translated, delegationDenied: true } : translated };
}
