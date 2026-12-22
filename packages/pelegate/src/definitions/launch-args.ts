// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: pure pi CLI argument building for one definition; managed-agent, approval and coordinator launch options removed.

import type { AgentDefinition, ContextFileRef } from "../ports/definitions.ts";
import {
  approvalConflict,
  approvalToolNames,
  APPROVAL_WILDCARD,
  configuredModel,
  configuredThinking,
  configuredToolPolicy,
  contextInheritance,
  normalizedToolNames,
  type ThinkingLevel,
} from "./agent-definitions.ts";

export interface DefinitionLaunchInput {
  /** Assignment model, already checked against the override settings. */
  model?: string;
  /** Assignment thinking level. */
  thinking?: ThinkingLevel;
  /** File holding the definition body, when it has one (pi). */
  bodyPromptPath?: string;
  /** The expanded definition body as text (Claude: it goes inline in argv). */
  bodyPrompt?: string;
  /** Context files discovered for the child's cwd; used when inheritance is partial. */
  contextFiles?: readonly ContextFileRef[];
  /** Absolute paths of the definition's resolved skills. */
  skillPaths?: readonly string[];
  /** Tools the policy may never remove (the child's own pelegate tools). */
  requiredTools?: readonly string[];
}

/** The pi CLI arguments one definition contributes: model, thinking, prompts, tools, skills, extensions. */
export function definitionLaunchArgs(
  definition: AgentDefinition,
  input: DefinitionLaunchInput,
): string[] {
  const { frontmatter } = definition;
  const args: string[] = [];
  const model = input.model ?? configuredModel(frontmatter);
  if (model !== undefined) args.push("--model", model);
  if (frontmatter.harness === "claude") {
    // Claude Code gets the model and the body (appended to its system prompt, whatever
    // systemPromptMode says: replacing it would drop Claude Code's own tool instructions).
    // `claude --help` lists no file variant, so the text is inline in argv and visible in `ps`,
    // like the inline --settings JSON. TODO(#68): tool policy, context
    // inheritance and thinking level are not mapped yet; skills and extensions are pi concepts and
    // rejected.
    // TODO(#236): P2. A Claude child has no PreToolUse hook mapped to the approval records yet, so
    // approvalTools is refused (running the tool ungated would be the silent alternative).
    if (approvalToolNames(frontmatter).length > 0)
      throw new Error(
        `agent ${definition.name} field approvalTools: not supported with harness claude, which has no hook that holds a call for the owner yet. Remove approvalTools from the definition or set harness: pi.`,
      );
    for (const field of ["skills", "extensions"] as const)
      if ((frontmatter[field]?.length ?? 0) > 0)
        throw new Error(
          `agent ${definition.name} field ${field}: not supported with harness claude. Remove ${field} from the definition or set harness: pi.`,
        );
    if (input.bodyPrompt) args.push("--append-system-prompt", input.bodyPrompt);
    return args;
  }
  // A model chosen at assignment time gets pi's default thinking for it, not the definition's.
  const thinking =
    input.thinking ?? (input.model === undefined ? configuredThinking(definition) : undefined);
  if (thinking !== undefined) args.push("--thinking", thinking);

  const mode = frontmatter.systemPromptMode ?? "append";
  if (input.bodyPromptPath !== undefined)
    args.push(
      mode === "replace" ? "--system-prompt" : "--append-system-prompt",
      input.bodyPromptPath,
    );

  const inheritance = contextInheritance(definition);
  if (!inheritance.global || !inheritance.ancestor || !inheritance.project) {
    args.push("--no-context-files");
    for (const file of input.contextFiles ?? [])
      if (inheritance[file.kind]) args.push("--append-system-prompt", file.path);
  }

  const requiredTools = [...new Set(input.requiredTools ?? [])];
  const conflict = approvalConflict(frontmatter, requiredTools);
  if (conflict) throw new Error(`agent ${definition.name} field approvalTools: ${conflict}`);
  const gated = approvalToolNames(frontmatter);
  // Passed through, "*" would grant every tool in --tools while the gate, which matches exact
  // names, held none of them.
  if (gated.includes(APPROVAL_WILDCARD))
    throw new Error(
      `agent ${definition.name} field approvalTools: "*" was not expanded before the launch arguments were built. Report this as a bug; name the gated tools instead of "*" meanwhile.`,
    );
  const policy = configuredToolPolicy(definition, requiredTools);
  const noTools =
    frontmatter.noTools === true ||
    (policy.explicit && normalizedToolNames(frontmatter.tools).length === 0);
  if (noTools) args.push("--no-tools");
  if (frontmatter.noBuiltinTools) args.push("--no-builtin-tools");
  const excluded = [...policy.excluded];
  if (policy.mode === "relative") {
    const operations = [...normalizedToolNames(frontmatter.tools)];
    for (const tool of requiredTools)
      if (!operations.includes(`+${tool}`)) operations.push(`+${tool}`);
    // Decided from the granted tools only: a gated mcp__ name must not lift the MCP exclusion.
    if (noTools && !operations.some((operation) => operation.startsWith("+mcp__"))) {
      operations.push("+mcp__");
      if (!excluded.includes("mcp__")) excluded.push("mcp__");
    }
    for (const tool of gated) if (!operations.includes(`+${tool}`)) operations.push(`+${tool}`);
    if (operations.length) args.push("--tools", operations.join(","));
  } else if (noTools || policy.mode === "explicit") {
    const selected = [...new Set([...policy.tools, ...requiredTools])];
    // Granted MCP tools decide the exclusion; gated names join the allowlist after it is decided.
    const grantsMcp = selected.some((tool) => tool.startsWith("mcp__"));
    for (const tool of gated) if (!selected.includes(tool)) selected.push(tool);
    if (selected.length) {
      // Keeps pi from treating a closed allowlist as "no allowlist" while still excluding MCP tools.
      if (!grantsMcp) {
        selected.push("mcp__");
        if (!excluded.includes("mcp__")) excluded.push("mcp__");
      }
      args.push("--tools", selected.join(","));
    }
  } else if (gated.length) {
    // The default tool set stays (no `tools` field): the gated names are added relative to it.
    args.push("--tools", gated.map((tool) => `+${tool}`).join(","));
  }
  if (excluded.length) args.push("--exclude-tools", excluded.join(","));

  const noSkills = frontmatter.noSkills ?? frontmatter.inheritSkills !== true;
  if (noSkills) args.push("--no-skills");
  for (const path of input.skillPaths ?? []) args.push("--skill", path);

  if (frontmatter.noExtensions) args.push("--no-extensions");
  for (const extension of frontmatter.extensions ?? []) args.push("--extension", extension);
  return args;
}
