// Whether the tools a pi definition takes away are really gone. pi matches removed names exactly
// and ignores one it does not have, so a misspelled removal would leave the tool with the child.

import type { AgentDefinition } from "../ports/definitions.ts";
import {
  approvalToolNames,
  configuredToolPolicy,
  DELEGATION_TOOL,
  isArrayModifier,
  matchesToolPattern,
  normalizedToolNames,
  PELEGATE_TOOLS,
  removedToolNames,
  requiredRemovalProblem,
} from "./agent-definitions.ts";
import { PI_TOOLS } from "./claude-launch-args.ts";
import { NOT_SHARED_TOOLS } from "./neutral-definitions.ts";

export { PELEGATE_TOOLS };

/**
 * The tools pi itself provides. pi-pelegate's parity test checks the built-ins against pi's list.
 */
export const PI_PROVIDED_TOOLS: readonly string[] = [
  ...PI_TOOLS.keys(),
  ...NOT_SHARED_TOOLS.keys(),
];

/** The tools of pi-bg, the companion extension. */
const PI_BG_TOOLS: readonly string[] = [
  "bg_adopt",
  "bg_kill",
  "bg_status",
  "bg_wait",
  "bg_output",
  "bg_write",
  "bg_monitor",
];

const OWN_MCP_PREFIX = "mcp__pelegate__";
const CLAUDE_NAMES: ReadonlyMap<string, string> = new Map(
  [...PI_TOOLS].map(([pi, claude]) => [claude.toLowerCase(), pi]),
);

export interface PiToolRemovalInput {
  /** `tools.namePrefix`. */
  namePrefix?: string;
  /** The launching owner's tools by exact name, asked only for a name pelegate does not know. */
  ownerTools?(): readonly string[] | undefined;
}

/** The names `excludeTools`, a `-name` entry of `tools` or an override's `-name` edit take away. */
function removalEntries({ frontmatter, removals = [] }: AgentDefinition): string[] {
  const last = new Map<string, boolean>();
  for (const entry of normalizedToolNames(frontmatter.tools).filter(isArrayModifier))
    last.set(entry.slice(1).trim(), entry.startsWith("-"));
  return [
    ...new Set([
      ...normalizedToolNames(frontmatter.excludeTools),
      ...[...last].filter(([, removed]) => removed).map(([name]) => name),
      ...removals.filter(({ field }) => field === "tools").map(({ name }) => name),
    ]),
  ];
}

/** Whether the child still has the tool registered as `name`, as far as the definition can tell. */
function keepsTool(definition: AgentDefinition, name: string, namePrefix: string): boolean {
  const { frontmatter } = definition;
  const entries = normalizedToolNames(frontmatter.tools);
  const removed = [
    ...normalizedToolNames(frontmatter.excludeTools),
    ...entries.filter((entry) => entry.startsWith("-")).map((entry) => entry.slice(1).trim()),
  ].flatMap((pattern) => removedToolNames(pattern, namePrefix));
  if (removed.some((pattern) => matchesToolPattern(pattern, name))) return false;
  if (approvalToolNames(frontmatter).includes(name)) return true;
  const granted = (list: readonly string[]) =>
    list.some((pattern) =>
      removedToolNames(pattern, namePrefix).some((each) => matchesToolPattern(each, name)),
    );
  const added = entries
    .filter((entry) => entry.startsWith("+"))
    .map((entry) => entry.slice(1).trim());
  const closed =
    frontmatter.tools !== undefined && !(entries.length > 0 && entries.every(isArrayModifier));
  if (closed) return granted(entries.filter((entry) => !isArrayModifier(entry)));
  const bare =
    frontmatter.noTools === true ||
    (frontmatter.noBuiltinTools === true && PI_PROVIDED_TOOLS.includes(name));
  return !bare || granted(added);
}

/**
 * Judges what a pi definition takes away. `problems` stop its launch: a tool the child would keep
 * because the removal spells it another way, or a required tool. `warnings` name removals that
 * matched nothing pelegate or the owner knows of.
 */
export function piToolRemovals(
  definition: AgentDefinition,
  requiredTools: readonly string[],
  input: PiToolRemovalInput = {},
): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  if (definition.frontmatter.harness === "claude") return { problems, warnings };
  const namePrefix = input.namePrefix ?? "";
  const { frontmatter } = definition;
  // Edits of approvalTools grant and take nothing.
  const removals = (definition.removals ?? []).filter(({ field }) => field !== "approvalTools");
  const known = new Set([
    ...PI_PROVIDED_TOOLS,
    ...PI_BG_TOOLS,
    ...PELEGATE_TOOLS.flatMap((name) => removedToolNames(name, namePrefix)),
    ...requiredTools,
  ]);
  // Lower case to the registered name; the prefixed one is listed last and wins.
  const byCase = new Map(
    [...PI_PROVIDED_TOOLS, ...PI_BG_TOOLS].map((name) => [name.toLowerCase(), name]),
  );
  for (const name of PELEGATE_TOOLS)
    for (const spelled of removedToolNames(name, namePrefix))
      byCase.set(spelled.toLowerCase(), `${namePrefix}${name}`);
  const meantBy = (name: string): string | undefined => {
    const bare = name.startsWith(OWN_MCP_PREFIX) ? name.slice(OWN_MCP_PREFIX.length) : name;
    return byCase.get(bare.toLowerCase()) ?? CLAUDE_NAMES.get(bare.toLowerCase());
  };
  const granted = normalizedToolNames(frontmatter.tools).filter((entry) => !isArrayModifier(entry));
  let owner: readonly string[] | undefined;
  const ownerHas = (name: string) => (owner ??= input.ownerTools?.() ?? []).includes(name);

  for (const name of removalEntries(definition)) {
    if (known.has(name) || name.includes("*") || ownerHas(name)) continue;
    const meant = meantBy(name);
    const quoted = JSON.stringify(name);
    if (meant !== undefined) {
      // delegate_agent is read without the prefix, and excluding it is how delegation goes.
      const delegation = meant === `${namePrefix}${DELEGATION_TOOL}`;
      if (!keepsTool(definition, meant, namePrefix)) continue;
      problems.push(
        !delegation && requiredTools.includes(meant)
          ? requiredRemovalProblem(definition, meant, namePrefix)
          : `agent ${definition.name} takes away ${quoted}, which is not a pi tool name, so the child would keep the tool. Write ${JSON.stringify(delegation ? DELEGATION_TOOL : meant)} instead.`,
      );
    } else if (
      !name.startsWith("mcp__") &&
      !granted.some((pattern) => matchesToolPattern(pattern, name)) &&
      !removals.some((removal) => removal.name === name && removal.matched)
    )
      warnings.push(
        `agent ${definition.name} takes away ${quoted}, which is not a tool pelegate knows. pi ignores a name no tool has, so check the spelling, or keep it if an extension provides that tool.`,
      );
  }
  try {
    configuredToolPolicy(definition, requiredTools, namePrefix);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  return { problems: [...new Set(problems)], warnings };
}
