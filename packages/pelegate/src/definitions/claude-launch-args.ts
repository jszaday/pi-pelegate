// What each definition field becomes for a Claude Code child: an argument, or a refusal that names the
// field, the cause and the fix. A field a definition leaves out keeps Claude Code's own default.
// Flags and tool names were checked against `claude --help` 2.1.358 and code.claude.com/docs.

import type { AgentDefinition, DefinitionFrontmatter } from "../ports/definitions.ts";
import {
  approvalToolNames,
  configuredModel,
  configuredThinking,
  DEFINITION_FIELDS,
  definitionDelegationEnabled,
  DELEGATION_TOOL,
  isArrayModifier,
  normalizedToolNames,
  VALID_THINKING_LEVELS,
  type DefinitionField,
  type ThinkingLevel,
} from "./agent-definitions.ts";

/** pi's built-in tool names, as Claude Code tools. */
export const PI_TOOLS: ReadonlyMap<string, string> = new Map([
  ["read", "Read"],
  ["bash", "Bash"],
  ["edit", "Edit"],
  ["write", "Write"],
  ["grep", "Grep"],
  ["find", "Glob"],
]);
/** Removing the first also removes the others, which can do the same: "no Bash" means no shell. */
const SAME_POWER: ReadonlyMap<string, readonly string[]> = new Map([
  ["Bash", ["PowerShell", "Monitor"]],
  ["Edit", ["NotebookEdit"]],
]);
const claudeTool = (name: string): string => PI_TOOLS.get(name) ?? name;

/** Tools that wait for a person: Claude Code denies or holds them in an unattended session. */
export const INTERACTIVE_TOOLS: readonly string[] = [
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
];

/**
 * Claude Code's built-in tools in a local session. A list, because Claude Code only warns on its own
 * screen about a name it does not know. A tool missing here is refused, never passed on unchecked.
 */
export const CLAUDE_TOOLS: readonly string[] = [
  "Agent",
  "Artifact",
  "Bash",
  "CronCreate",
  "CronDelete",
  "CronList",
  "Edit",
  "EnterWorktree",
  "ExitWorktree",
  "Glob",
  "Grep",
  "LSP",
  "ListAgents",
  "ListMcpResourcesTool",
  "McpEvents",
  "McpTaskCheck",
  "Monitor",
  "NotebookEdit",
  "PowerShell",
  "PushNotification",
  "REPL",
  "Read",
  "ReadMcpResourceTool",
  "ReadNotifications",
  "RemoteTrigger",
  "ReportFindings",
  "SavePlugin",
  "ScheduleWakeup",
  "SendMessage",
  "SendUserFile",
  "Skill",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskStop",
  "TaskUpdate",
  "TodoWrite",
  "ToolSearch",
  "WaitForMcpServers",
  "WebFetch",
  "WebSearch",
  "Workflow",
  "Write",
  ...INTERACTIVE_TOOLS,
];

/** The levels `claude --effort` takes. */
const EFFORT_LEVELS: readonly ThinkingLevel[] = ["low", "medium", "high", "xhigh", "max"];

const OWN_MCP_PREFIX = "mcp__pelegate__";
/**
 * MCP servers built in to Claude Code. It can load them even with --strict-mcp-config, and --tools
 * does not cover MCP, so a closed list denies them. The names come from Claude Code's docs (mcp.md,
 * managed-mcp.md, computer-use.md); that a deny rule matches these servers is not tested live.
 */
const ARTIFACTS_SERVER = "mcp__claude-artifacts"; // goes with the Artifact tool
const BUILT_IN_SERVERS: readonly string[] = [
  "mcp__computer-use",
  "mcp__claude-in-chrome",
  "mcp__ide",
  "mcp__workspace",
  "mcp__Claude_Preview",
  "mcp__Claude_Browser",
];
/**
 * A subagent can be offered these although `--tools` leaves them out (seen live with Claude Code
 * 2.1.358), and code in Code Mode can too (docs only), so a closed list denies the ones not granted.
 */
const RETURNING_TOOLS: readonly string[] = ["Glob", "Grep"];
/** `mcp__server`, `mcp__server__tool` or `mcp__server__*`: the forms a deny rule matches. */
const MCP_NAME = /^mcp__[A-Za-z0-9_-]+(?:__\*)?$/u;
const MODEL_THINKING_SUFFIX = new RegExp(`:(?:${VALID_THINKING_LEVELS.join("|")})$`, "u");

type Refuse = (field: DefinitionField, reason: string) => void;

const unsupported = (field: DefinitionField, why = ""): string =>
  `not supported with harness claude${why}. Remove ${field} from the definition or set harness: pi.`;

/** `model` as `claude --model` takes it, or why it cannot be. The one rule for every model source. */
function claudeModel(model: string): { model: string } | { problem: string } {
  const name = model.trim();
  const expected =
    "Use a Claude Code alias (haiku, sonnet, opus), a full model id (claude-haiku-5-5) or anthropic/<model id>";
  // A Bedrock inference profile is an ARN, which has slashes of its own.
  const slash = name.startsWith("arn:") ? -1 : name.indexOf("/");
  const id = slash < 0 ? name : name.slice(slash + 1);
  if (slash >= 0 && name.slice(0, slash) !== "anthropic")
    return {
      problem: `${JSON.stringify(name)} names the provider ${JSON.stringify(name.slice(0, slash))}, and harness claude runs only Claude models. ${expected}, or set harness: pi.`,
    };
  if (!id || (slash >= 0 && id.includes("/")))
    return { problem: `${JSON.stringify(name)} is not a model Claude Code can take. ${expected}.` };
  if (MODEL_THINKING_SUFFIX.test(id))
    return {
      problem: `${JSON.stringify(name)} ends in a thinking level, which only pi reads from a model name. Remove the ending and set thinking instead.`,
    };
  return { model: id };
}

/**
 * The owner's model for a Claude child whose definition and assignment name none. Nobody chose it
 * for this child, so one Claude Code cannot take is left out: Claude Code then uses its own default.
 */
export function claudeInheritedModel(ownerModel: string): string | undefined {
  const mapped = claudeModel(ownerModel);
  return "model" in mapped ? mapped.model : undefined;
}

const thinkingProblem = (level: ThinkingLevel): string | undefined =>
  EFFORT_LEVELS.includes(level)
    ? undefined
    : `${JSON.stringify(level)} has no counterpart in Claude Code, whose effort levels are ${EFFORT_LEVELS.join(", ")}. Use low for the least thinking, or leave thinking out for the model's default.`;

/** Why `name` is not a tool a Claude Code child can be granted or denied. */
function unknownTool(name: string): string {
  const quoted = JSON.stringify(name);
  if (name.includes("*"))
    return `${quoted} is a wildcard, which harness claude does not take here. Name each tool.`;
  if (/[()]/u.test(name))
    return `${quoted} is a Claude Code permission rule, and pelegate grants or removes whole tools only. Name the tool alone, and put the rule in the permissions of your Claude Code settings.`;
  if (name.startsWith("mcp__"))
    return `${quoted} is not available: pelegate gives a Claude Code child no MCP server but its own. Remove it, or set harness: pi.`;
  if (name === "ls") return '"ls" has no counterpart in Claude Code. Use Glob, which lists files.';
  const near = CLAUDE_TOOLS.find((tool) => tool.toLowerCase() === name.toLowerCase());
  if (near) return `${quoted} is not a Claude Code tool name. Did you mean ${near}?`;
  return `${quoted} is not a tool pelegate knows in Claude Code. Use one of pi's names ${[...PI_TOOLS.keys()].join(", ")}, or a Claude Code tool name such as Read or WebFetch, spelled exactly.`;
}

interface ToolSelection {
  /** The only built-in tools of the child; undefined keeps Claude Code's default set. */
  available?: string[];
  denied: string[];
}

/**
 * Resolves tools, excludeTools, noTools and noBuiltinTools together. A plain list, noTools or
 * noBuiltinTools closes the set; otherwise Claude Code's default set stays, minus what is excluded.
 */
function selectTools(
  definition: AgentDefinition,
  requiredTools: readonly string[],
  refuse: Refuse,
): ToolSelection {
  const { frontmatter, removals = [] } = definition;
  const delegates = definitionDelegationEnabled(definition);
  const entries = normalizedToolNames(frontmatter.tools);
  const closed =
    frontmatter.noTools === true ||
    frontmatter.noBuiltinTools === true ||
    (frontmatter.tools !== undefined && !(entries.length > 0 && entries.every(isArrayModifier)));
  const granted = new Set<string>();
  const removed = new Map<string, string>();
  const excluded = new Set<string>();
  const denied = new Set<string>();
  const isOwn = (name: string) =>
    requiredTools.includes(
      name.startsWith(OWN_MCP_PREFIX) ? name.slice(OWN_MCP_PREFIX.length) : name,
    );

  const grant = (name: string) => {
    if (isOwn(name)) return; // always granted
    if (name === DELEGATION_TOOL && !delegates) {
      refuse(
        "tools",
        `it grants ${JSON.stringify(name)}, but this definition may not delegate. Give it a non-empty agents list without excluding ${name}, or remove ${name} from tools.`,
      );
      return;
    }
    const tool = claudeTool(name);
    if (INTERACTIVE_TOOLS.includes(tool))
      refuse(
        "tools",
        `${JSON.stringify(name)} waits for a person, and nobody answers in a delegated session. Remove it; the agent asks its owner with await_owner.`,
      );
    else if (CLAUDE_TOOLS.includes(tool)) granted.add(tool);
    else refuse("tools", unknownTool(name));
  };
  /** The tools `name` removes; none, and a refusal, when it is not a tool that can be removed. */
  const removedBy = (field: "tools" | "excludeTools", name: string): readonly string[] => {
    if (name === `${OWN_MCP_PREFIX}${DELEGATION_TOOL}`) {
      refuse(field, `${JSON.stringify(name)} is not read here. Use ${DELEGATION_TOOL} instead.`);
      return [];
    }
    if (isOwn(name) || `${name}__`.startsWith(OWN_MCP_PREFIX)) {
      refuse(
        field,
        `${JSON.stringify(name)} is pelegate's own tool, which every child keeps. Remove that entry.`,
      );
      return [];
    }
    if (name === DELEGATION_TOOL) return []; // denied below when the definition has agents
    const tool = claudeTool(name);
    if (MCP_NAME.test(name) || CLAUDE_TOOLS.includes(tool))
      return [tool, ...(SAME_POWER.get(tool) ?? [])];
    refuse(field, unknownTool(name));
    return [];
  };
  const removeFromTools = (name: string) => {
    for (const tool of removedBy("tools", name)) {
      removed.set(tool, name);
      if (!closed || MCP_NAME.test(tool)) denied.add(tool);
    }
  };

  for (const entry of entries) {
    const name = isArrayModifier(entry) ? entry.slice(1).trim() : entry;
    // A later "+delegate_agent" gave delegation back, so the "-" before it takes nothing away.
    if (entry.startsWith("-") && name === DELEGATION_TOOL && delegates) continue;
    if (entry.startsWith("-")) removeFromTools(name);
    else if (entry.startsWith("+") && !closed && !isOwn(name))
      refuse(
        "tools",
        `${JSON.stringify(entry)} cannot add a tool to Claude Code's default set, because Claude Code takes either that set or a full list. List every tool the agent needs by plain name.`,
      );
    else grant(name);
  }
  // An overlay's removals are gone from the composed lists. One that matched a name Claude Code does
  // not have (a pi extension's tool) did its work; any other must hold for the tool it means.
  const edits = removals.filter(
    ({ name, matched }) => !matched || CLAUDE_TOOLS.includes(claudeTool(name)),
  );
  for (const edit of edits) if (edit.field === "tools") removeFromTools(edit.name);
  // `-Bash` on a base that lists bash ends up here.
  for (const [tool, name] of removed)
    if (granted.has(tool))
      refuse(
        "tools",
        `it both grants ${tool} and removes it with ${JSON.stringify(`-${name}`)}. Keep one, and in an override spell the tool as the definition it edits does.`,
      );
  if (frontmatter.noBuiltinTools === true && granted.size > 0)
    refuse(
      "noBuiltinTools",
      `it removes every built-in tool, and tools grants ${[...granted].join(", ")}, which are built in to Claude Code. Remove tools, or remove noBuiltinTools and list the tools by plain name.`,
    );
  for (const name of normalizedToolNames(frontmatter.excludeTools))
    for (const tool of removedBy("excludeTools", name)) {
      excluded.add(tool);
      granted.delete(tool);
      if (!closed || MCP_NAME.test(tool)) denied.add(tool);
    }
  for (const { field, name } of edits) {
    if (field !== "excludeTools") continue;
    const tool = claudeTool(name);
    if (excluded.has(tool))
      refuse(
        "excludeTools",
        `${JSON.stringify(`-${name}`)} does not lift the exclusion of ${tool}. Spell the tool as the definition it edits does.`,
      );
    else if (!CLAUDE_TOOLS.includes(tool) && !MCP_NAME.test(tool))
      refuse("excludeTools", unknownTool(name));
  }
  // --tools does not cover MCP and pelegate's server is allowed as a whole, so a definition that
  // lists agents and takes delegation away (excludeTools, "-", noTools) is denied the tool itself.
  if (definition.delegationDenied || ((frontmatter.agents?.length ?? 0) > 0 && !delegates))
    denied.add(`${OWN_MCP_PREFIX}${DELEGATION_TOOL}`);
  if (closed ? !granted.has("Artifact") : denied.has("Artifact")) denied.add(ARTIFACTS_SERVER);
  if (closed)
    for (const name of [
      ...BUILT_IN_SERVERS,
      ...RETURNING_TOOLS.filter((tool) => !granted.has(tool)),
    ])
      denied.add(name);
  return { ...(closed ? { available: [...granted] } : {}), denied: [...denied] };
}

interface FieldInput {
  frontmatter: DefinitionFrontmatter;
  definition: AgentDefinition;
  hasBody: boolean;
}
/** Why the field's value cannot be honoured, else undefined. */
type FieldRule = (input: FieldInput) => string | undefined;

/** Read by the catalog or the launch before any harness is involved. */
const neutral: FieldRule = () => undefined;
/** Judged by `selectTools`, because these four fields decide one set. */
const inToolSelection: FieldRule = () => undefined;
/** Turned into --disable-slash-commands by `claudeLaunchArgs`; every value can be honoured. */
const skillsSwitch: FieldRule = () => undefined;
const contextRule =
  (field: DefinitionField): FieldRule =>
  ({ frontmatter }) =>
    // TODO(#68): a Claude child loads its CLAUDE.md files when these fields are left out. `false`
    // is refused until pelegate can turn them off (Claude Code's claudeMdExcludes setting).
    frontmatter[field] === false
      ? `false is not supported with harness claude, which loads its CLAUDE.md or AGENTS.md files itself. Remove ${field} to accept that, or set harness: pi.`
      : undefined;

/**
 * The outcome of every definition field with harness claude. `satisfies` makes a field added to
 * DEFINITION_FIELDS a type error here until someone decides what it does.
 */
const FIELD_RULES = {
  name: neutral,
  description: neutral,
  enabled: neutral,
  harness: neutral,
  bodyMode: neutral,
  model: ({ frontmatter }) => {
    const model = configuredModel(frontmatter);
    const mapped = model === undefined ? undefined : claudeModel(model);
    return mapped && "problem" in mapped ? mapped.problem : undefined;
  },
  thinking: ({ definition }) => {
    const level = configuredThinking(definition);
    return level === undefined ? undefined : thinkingProblem(level);
  },
  systemPromptMode: ({ frontmatter, hasBody }) =>
    frontmatter.systemPromptMode === "replace" && !hasBody
      ? "replace needs a body to replace Claude Code's system prompt with. Write one, or remove systemPromptMode."
      : undefined,
  permission: ({ frontmatter }) =>
    Object.keys(frontmatter.permission ?? {}).length > 0
      ? unsupported("permission", "; list what the agent may use in tools")
      : undefined,
  tools: inToolSelection,
  excludeTools: inToolSelection,
  noTools: inToolSelection,
  noBuiltinTools: inToolSelection,
  // Refused or merged into `tools` by the translation (neutral-definitions.ts).
  piTools: neutral,
  claudeTools: neutral,
  // TODO(#236): P2. A Claude child has no PreToolUse hook mapped to the approval records yet, so
  // approvalTools is refused (running the tool ungated would be the silent alternative).
  approvalTools: ({ frontmatter }) =>
    approvalToolNames(frontmatter).length > 0
      ? unsupported("approvalTools", ", which has no hook that holds a call for the owner yet")
      : undefined,
  skills: ({ frontmatter }) =>
    (frontmatter.skills?.length ?? 0) > 0 ? unsupported("skills") : undefined,
  noSkills: skillsSwitch,
  inheritSkills: skillsSwitch,
  extensions: ({ frontmatter }) =>
    (frontmatter.extensions?.length ?? 0) > 0 ? unsupported("extensions") : undefined,
  noExtensions: ({ frontmatter }) =>
    frontmatter.noExtensions === true
      ? unsupported(
          "noExtensions",
          ": it is about pi's extensions, and Claude Code plugins are off unless plugins names them",
        )
      : undefined,
  agents: neutral,
  /** Turned into the child's `enabledPlugins` by the launch (services/claude-plugins.ts). */
  plugins: neutral,
  inheritGlobalContext: contextRule("inheritGlobalContext"),
  inheritAncestorContext: contextRule("inheritAncestorContext"),
  inheritProjectContext: contextRule("inheritProjectContext"),
} satisfies Record<DefinitionField, FieldRule>;

function resolveFields(
  definition: AgentDefinition,
  requiredTools: readonly string[],
  body = definition.body,
): { problems: string[]; tools: ToolSelection } {
  const problems: string[] = [];
  const refuse: Refuse = (field, reason) =>
    void problems.push(`agent ${definition.name} field ${field}: ${reason}`);
  const { frontmatter } = definition;
  const input = { frontmatter, definition, hasBody: body.trim().length > 0 };
  for (const field of DEFINITION_FIELDS) {
    const reason = FIELD_RULES[field](input);
    if (reason !== undefined) refuse(field, reason);
  }
  return { problems, tools: selectTools(definition, requiredTools, refuse) };
}

/** Every reason a `harness: claude` definition cannot be launched as written; empty for others. */
export function claudeDefinitionProblems(
  definition: AgentDefinition,
  requiredTools: readonly string[],
): string[] {
  return definition.frontmatter.harness === "claude"
    ? resolveFields(definition, requiredTools).problems
    : [];
}

/** The Claude Code arguments one definition contributes; throws naming every field it cannot honour. */
export function claudeLaunchArgs(
  definition: AgentDefinition,
  input: {
    model?: string;
    thinking?: ThinkingLevel;
    /** The expanded body; the definition's own text is judged when it is absent. */
    bodyPrompt?: string;
    requiredTools?: readonly string[];
  },
): string[] {
  const { frontmatter } = definition;
  const { problems, tools } = resolveFields(
    definition,
    input.requiredTools ?? [],
    input.bodyPrompt,
  );
  const requested = input.model ?? configuredModel(frontmatter);
  const model = requested === undefined ? undefined : claudeModel(requested);
  // A model chosen at assignment time gets its own default effort, not the definition's, as for pi.
  const thinking =
    input.thinking ?? (input.model === undefined ? configuredThinking(definition) : undefined);
  const refuseCall = (what: string, reason: string) =>
    problems.push(`${what} requested for agent ${definition.name}: ${reason}`);
  if (input.model !== undefined && model && "problem" in model) refuseCall("model", model.problem);
  const badThinking = input.thinking === undefined ? undefined : thinkingProblem(input.thinking);
  if (badThinking !== undefined) refuseCall("thinking", badThinking);
  if (problems.length > 0) throw new Error(problems.join("\n"));

  const args: string[] = [];
  if (model && "model" in model) args.push("--model", model.model);
  if (thinking !== undefined) args.push("--effort", thinking);
  if (tools.available) {
    // --tools decides which built-in tools exist. --allowedTools lets them run unasked, as in pi:
    // nobody answers a prompt in the child. dontAsk turns every other prompt into a denial that
    // the child can report. --no-chrome turns the browser tools off.
    args.push("--tools", tools.available.join(","));
    if (tools.available.length > 0) args.push("--allowedTools", tools.available.join(","));
    args.push("--permission-mode", "dontAsk", "--no-chrome");
  }
  if (tools.denied.length > 0) args.push("--disallowedTools", tools.denied.join(","));
  if (frontmatter.noSkills ?? frontmatter.inheritSkills === false)
    args.push("--disable-slash-commands");
  // TODO(#68): the body is inline in argv, so `ps` shows it and the argv limit bounds it. Claude
  // Code documents --append-system-prompt-file; using it beside the preamble needs 2.1.283.
  if (input.bodyPrompt)
    args.push(
      frontmatter.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt",
      input.bodyPrompt,
    );
  return args;
}
