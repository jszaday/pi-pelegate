// `harness: any` definitions (#472): the rules they must meet, and their translation into a
// definition of one harness. Nothing after the translation reads `any`. Only pi for now.

import type { AgentDefinition, Translation } from "../ports/definitions.ts";
import {
  APPROVAL_WILDCARD,
  configuredModel,
  DELEGATION_TOOL,
  definitionDelegationEnabled,
  isArrayModifier,
  VALID_THINKING_LEVELS,
} from "./agent-definitions.ts";
// The shared names: pi's, each mapped to the Claude Code tool with the same kind of access.
import { PI_TOOLS as SHARED_TOOLS } from "./claude-launch-args.ts";

export { SHARED_TOOLS };

/** pi's tools that a neutral definition may not name: why, and what to write instead. */
export const NOT_SHARED_TOOLS: ReadonlyMap<string, { why: string; instead: string }> = new Map(
  (
    [
      ["ls", "Claude Code has no such tool", "Write find, which lists files, or remove ls"],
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

function neutralProblems(definition: AgentDefinition): string[] {
  const { frontmatter } = definition;
  const problems: string[] = [];
  const refuse = (field: string, reason: string) =>
    problems.push(`agent ${definition.name} field ${field} (harness any, on pi): ${reason}`);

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
  if (model !== undefined && (!PROVIDER_MODEL.test(model) || THINKING_SUFFIX.test(model)))
    refuse(
      "model",
      `${JSON.stringify(model)} is not of the form provider/id without a thinking ending. Write for example anthropic/<model id> and set thinking separately; tier words such as sonnet are not supported yet.`,
    );
  return problems;
}

/**
 * The definition as the harness runs it, or every rule it breaks. A definition of one harness is
 * returned as it is. The delegation decision is taken here, from the composed definition, so that
 * no tool added for one harness can change it: a child that may not delegate loses `agents`.
 */
export function translateNeutral(definition: AgentDefinition): Translation {
  if (definition.frontmatter.harness !== "any") return { definition };
  const problems = neutralProblems(definition);
  if (problems.length > 0) return { problems };
  const { agents, ...frontmatter } = definition.frontmatter;
  return {
    definition: {
      ...definition,
      frontmatter: {
        ...frontmatter,
        harness: "pi",
        ...(agents !== undefined && definitionDelegationEnabled(definition) ? { agents } : {}),
      },
    },
  };
}
