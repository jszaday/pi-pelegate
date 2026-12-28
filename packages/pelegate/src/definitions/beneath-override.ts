// What an override takes from the file beneath it by what it says elsewhere than in `tools`: a switch
// that turns tools off, or an approval gate on a tool granted there. Without this the list beneath
// would still grant what the override narrows.

import type { DefinitionFrontmatter } from "../ports/definitions.ts";
import { isArrayModifier, normalizedToolNames } from "./agent-definitions.ts";
import { CLAUDE_TOOLS } from "./claude-launch-args.ts";
import { PI_PROVIDED_TOOLS } from "./pi-tool-removals.ts";

const isBuiltIn = (name: string): boolean =>
  PI_PROVIDED_TOOLS.includes(name) || CLAUDE_TOOLS.includes(name);

/** The names `override` itself puts behind approval; "-name" edits and "*" name no grant to move. */
function gatedBy({ approvalTools }: DefinitionFrontmatter): Set<string> {
  return new Set(
    (approvalTools ?? [])
      .map((entry) => entry.trim())
      .filter((entry) => !entry.startsWith("-"))
      .map((entry) => entry.replace(/^\+/u, "").trim()),
  );
}

/**
 * `base` as `override` composes with it: without the tool grants that the override's `noTools`,
 * `noBuiltinTools` or `approvalTools` take over. Only what is beneath is touched, so a file that
 * sets such a field and grants tools itself means what it did.
 */
export function beneathOverride(
  base: DefinitionFrontmatter,
  override: DefinitionFrontmatter,
): DefinitionFrontmatter {
  if (base.tools === undefined) return base;
  if (override.noTools === true) return { ...base, tools: [] };
  const gated = gatedBy(override);
  const entries = normalizedToolNames(base.tools);
  const kept = entries.filter((entry) => {
    if (entry.startsWith("-")) return true;
    const name = entry.replace(/^\+/u, "").trim();
    return !gated.has(name) && !(override.noBuiltinTools === true && isBuiltIn(name));
  });
  if (kept.length === entries.length) return base;
  // Emptied edits of the default set leave that set; an emptied list grants nothing.
  if (kept.length === 0 && entries.every(isArrayModifier)) {
    const { tools: _tools, ...rest } = base;
    return rest;
  }
  return { ...base, tools: kept };
}
