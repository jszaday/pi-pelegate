// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: pure frontmatter validation, overlay composition, tool policy and context rules; coordinator categories, private-repository layer and file editing removed.

import type {
  AgentDefinition,
  ApprovalExpansion,
  DefinitionFrontmatter,
  DefinitionSummary,
  ListRemoval,
  OwnerTools,
  ResolvedDefinition,
} from "../ports/definitions.ts";

export const VALID_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ThinkingLevel = (typeof VALID_THINKING_LEVELS)[number];
const THINKING_LEVELS = new Set<string>(VALID_THINKING_LEVELS);
const SYSTEM_PROMPT_MODES = new Set(["append", "replace"]);
export const VALID_HARNESSES = ["pi", "claude", "any"] as const;
export type BodyMode = "replace" | "append";
const BODY_MODES = new Set<string>(["append", "replace"]);
const BOOLEAN_FIELDS = [
  "enabled",
  "noTools",
  "noBuiltinTools",
  "noSkills",
  "noExtensions",
  "inheritGlobalContext",
  "inheritAncestorContext",
  "inheritProjectContext",
  "inheritSkills",
] as const;
const ARRAY_FIELDS = [
  "tools",
  "excludeTools",
  "approvalTools",
  "skills",
  "extensions",
  "agents",
] as const;
/** An exact Claude Code plugin id, `name@marketplace`. */
const PLUGIN_ID = /^[^\s@,*]+@[^\s@,*]+$/u;
/** Whether a `plugins` entry, a "+" or "-" edit included, names one plugin. */
export const isPluginEntry = (entry: string): boolean =>
  PLUGIN_ID.test((isArrayModifier(entry) ? entry.slice(1) : entry).trim());
/**
 * Lists of tools for one harness (#472). Not among ARRAY_FIELDS: a bad value must refuse the
 * launch and never invalidate the file, which would let a wider definition beneath it run.
 */
export const EXTRA_TOOL_FIELDS = ["piTools", "claudeTools"] as const;
/** The list fields a bad value leaves in place, for the launch to refuse (neutral-definitions.ts). */
const UNCHECKED_LIST_FIELDS = [...EXTRA_TOOL_FIELDS, "plugins"] as const;
/** Every frontmatter field pelegate reads. A harness decides each one (claude-launch-args.ts). */
export const DEFINITION_FIELDS = [
  "name",
  "description",
  "model",
  "harness",
  "thinking",
  "systemPromptMode",
  "bodyMode",
  "permission",
  ...BOOLEAN_FIELDS,
  ...ARRAY_FIELDS,
  ...UNCHECKED_LIST_FIELDS,
] as const;
export type DefinitionField = (typeof DEFINITION_FIELDS)[number];
const KNOWN_FIELDS = new Set<string>(DEFINITION_FIELDS);

/** The delegation tool a definition needs in its tool policy to delegate onward. */
export const DELEGATION_TOOL = "delegate_agent";

/** The tools a child needs to talk to its owner, without `tools.namePrefix`. */
const PELEGATE_CHILD_TOOLS: readonly string[] = [
  "whoami",
  "await_owner",
  "notify_owner",
  "attach_handoff",
];

/** pelegate's tool names without `tools.namePrefix`; a parity test checks them against the registries. */
export const PELEGATE_TOOLS: readonly string[] = [
  DELEGATION_TOOL,
  "resume_agent",
  "steer_agent",
  "interrupt_agent",
  "reply_agent",
  "answer_tool_call",
  "defer_agent",
  "stop_agent",
  "inspect_agent",
  "read_agent_transcript",
  "read_evidence",
  "list_agents",
  "list_peers",
  "message_peer",
  ...PELEGATE_CHILD_TOOLS,
];

/**
 * The names a removal of `name` covers. A definition may name pelegate's tools without
 * `tools.namePrefix`, so such a name also removes the registered one.
 */
export function removedToolNames(name: string, namePrefix: string): string[] {
  return namePrefix && PELEGATE_TOOLS.includes(name) ? [name, `${namePrefix}${name}`] : [name];
}

/** Why a definition cannot take `name`, one of the child's required tools, away. */
export function requiredRemovalProblem(
  definition: AgentDefinition,
  name: string,
  namePrefix: string,
): string {
  const advice = PELEGATE_CHILD_TOOLS.some((tool) => `${namePrefix}${tool}` === name)
    ? ""
    : `; to keep the child from starting agents, exclude ${DELEGATION_TOOL}`;
  return `agent ${definition.name} excludeTools cannot remove required tool ${JSON.stringify(name)}: every child keeps the tools it talks to its owner with, and a child that may delegate keeps the tools that run its agents. Delete that entry from excludeTools${advice}.`;
}

/** Frontmatter keys no pelegate version reads; they are kept but reported once per file. */
export function unknownFrontmatterFields(frontmatter: DefinitionFrontmatter): string[] {
  return Object.keys(frontmatter).filter((field) => !KNOWN_FIELDS.has(field));
}

function isPlainObject(value: unknown): value is { [key: string]: unknown } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const isArrayModifier = (entry: string): boolean =>
  entry.startsWith("+") || entry.startsWith("-");

/** The `approvalTools` entry for every tool the owner holds that the child is not granted (#377). */
export const APPROVAL_WILDCARD = "*";

/** A name that cannot travel as one exact name in `--tools` or in the child's gated list. */
const UNUSABLE_TOOL_NAME = /^[+-]|[*,\s]/u;

/** `approvalTools` entries without padding, also after the sign: an edit must never miss its name. */
function approvalEntries(entries: readonly string[] | undefined): string[] {
  return (entries ?? [])
    .map((entry) => entry.trim())
    .map((entry) => (isArrayModifier(entry) ? `${entry[0]}${entry.slice(1).trim()}` : entry))
    .filter(Boolean);
}

export function normalizedToolNames(tools: readonly string[] | undefined): string[] {
  return (tools ?? [])
    .flatMap((tool) => tool.split(","))
    .map((tool) => tool.trim())
    .filter(Boolean);
}

export function matchesToolPattern(pattern: string, name: string): boolean {
  if (!pattern.includes("*")) return pattern === name;
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, "u").test(name);
}

type Invalid = (field: string, reason: string) => never;

function validateArrayFields(frontmatter: DefinitionFrontmatter, invalid: Invalid): void {
  for (const field of ARRAY_FIELDS) {
    const value = frontmatter[field];
    if (value === undefined) continue;
    const explicit = Array.isArray(value)
      ? (value as unknown[]).filter((entry) => typeof entry !== "string" || !isArrayModifier(entry))
      : [];
    if (
      !Array.isArray(value) ||
      value.some((entry) => typeof entry !== "string" || entry.trim().length === 0) ||
      (field === "agents" && new Set(explicit).size !== explicit.length)
    )
      invalid(
        field,
        field === "agents"
          ? "must be an array with unique explicit names and non-empty modifiers"
          : "must be an array of non-empty strings",
      );
    const entries =
      field === "tools"
        ? normalizedToolNames(value)
        : field === "approvalTools"
          ? approvalEntries(value)
          : value;
    for (const entry of entries)
      if (
        isArrayModifier(entry) &&
        (!entry.slice(1).trim() || (field === "tools" && entry.slice(1).trim().includes("*")))
      )
        invalid(
          field,
          field === "tools"
            ? "modifiers require exact tool names without wildcards"
            : "modifiers require a non-empty name",
        );
    // A gate keys on the call's exact name: a pattern or a comma list would silently gate nothing.
    // The one exception, "*" alone, is replaced by exact names at launch (expandApprovalTools).
    if (field === "approvalTools")
      for (const entry of entries) {
        const name = isArrayModifier(entry) ? entry.slice(1) : entry;
        if (name !== APPROVAL_WILDCARD && UNUSABLE_TOOL_NAME.test(name))
          invalid(
            field,
            `${JSON.stringify(entry)} is not an exact tool name; list one tool name per entry, without wildcards, commas or spaces, or "*" alone for every tool the owner holds that this agent is not granted. To keep tools out by pattern, use excludeTools`,
          );
      }
  }
}

/** Throws a cause-stating error when `frontmatter` breaks the definition format. */
export function validateFrontmatter(
  frontmatter: DefinitionFrontmatter,
  source: string,
  options: { allowBodyMode?: boolean } = {},
): void {
  const name = typeof frontmatter.name === "string" ? frontmatter.name : "";
  const invalid: Invalid = (field, reason) => {
    throw new Error(`${source}${name ? ` agent ${name}` : ""} field ${field}: ${reason}`);
  };
  if (frontmatter.permission !== undefined && !isPlainObject(frontmatter.permission))
    invalid("permission", "must be a mapping");
  if (typeof frontmatter.name !== "string" || !frontmatter.name)
    invalid("name", "must be a non-empty string");
  for (const field of BOOLEAN_FIELDS)
    if (frontmatter[field] !== undefined && typeof frontmatter[field] !== "boolean")
      invalid(field, "must be a boolean");
  validateArrayFields(frontmatter, invalid);
  const conflict = approvalConflict(frontmatter, []);
  if (conflict) invalid("approvalTools", conflict);
  if (
    frontmatter.model !== undefined &&
    (typeof frontmatter.model !== "string" || !frontmatter.model)
  )
    invalid("model", "must be a non-empty string");
  if (
    frontmatter.harness !== undefined &&
    !(VALID_HARNESSES as readonly unknown[]).includes(frontmatter.harness)
  )
    invalid("harness", `must be one of ${VALID_HARNESSES.join(", ")}`);
  if (frontmatter.description !== undefined && typeof frontmatter.description !== "string")
    invalid("description", "must be a string");
  if (
    frontmatter.thinking !== undefined &&
    frontmatter.thinking !== false &&
    (typeof frontmatter.thinking !== "string" || !THINKING_LEVELS.has(frontmatter.thinking))
  )
    invalid("thinking", "must be one of off, minimal, low, medium, high, xhigh, max, or false");
  const mode = frontmatter.systemPromptMode;
  if (mode !== undefined && (typeof mode !== "string" || !SYSTEM_PROMPT_MODES.has(mode)))
    invalid("systemPromptMode", "must be append or replace");
  const bodyMode = frontmatter.bodyMode;
  if (bodyMode !== undefined && (typeof bodyMode !== "string" || !BODY_MODES.has(bodyMode)))
    invalid("bodyMode", "must be append or replace");
  if (bodyMode !== undefined && !options.allowBodyMode)
    invalid("bodyMode", "only valid when overlaying an existing agent");
}

function applyArrayModifiers(base: readonly string[], entries: readonly string[]): string[] {
  const plain = entries.filter((entry) => !isArrayModifier(entry));
  const result = plain.length > 0 || entries.length === 0 ? [...new Set(plain)] : [...base];
  for (const entry of entries) {
    if (!isArrayModifier(entry)) continue;
    const value = entry.slice(1).trim();
    const index = result.indexOf(value);
    if (entry[0] === "+" && index < 0) result.push(value);
    if (entry[0] === "-" && index >= 0) result.splice(index, 1);
  }
  return result;
}

/** What an `approvalTools` list says, with its edits applied. */
interface ApprovalPolicy {
  /** The list holds `"*"`. */
  wildcard: boolean;
  /** Tools gated by name. */
  names: string[];
  /** Names a `-name` keeps out of `"*"`. */
  except: string[];
}

/**
 * Applies `override` to `base` like the other lists (a plain entry replaces, `+`/`-` edit), except
 * that a `-name` beside `"*"` is kept: the names `"*"` stands for are not known until launch.
 * Whether `"*"` is there is settled over the whole list first, so entry order does not matter.
 */
function approvalPolicy(
  base: readonly string[] | undefined,
  override: readonly string[],
): ApprovalPolicy {
  const entries = approvalEntries(override);
  const plain = entries.filter((entry) => !isArrayModifier(entry));
  const start = plain.length > 0 || entries.length === 0 ? plain : approvalEntries(base);
  let wildcard = start.includes(APPROVAL_WILDCARD);
  const names = new Set(
    start.filter((entry) => entry !== APPROVAL_WILDCARD && !isArrayModifier(entry)),
  );
  const except = new Set(
    start.filter((entry) => entry.startsWith("-")).map((entry) => entry.slice(1)),
  );
  const edits = entries.filter(isArrayModifier).map((entry) => ({
    add: entry[0] === "+",
    name: entry.slice(1),
  }));
  for (const { add, name } of edits)
    if (name === APPROVAL_WILDCARD) {
      wildcard = add;
      if (!add) except.clear();
    }
  for (const { add, name } of edits) {
    if (name === APPROVAL_WILDCARD) continue;
    (add ? names : except).add(name);
    (add ? except : names).delete(name);
  }
  return { wildcard, names: [...names], except: wildcard ? [...except] : [] };
}

/** The trimmed entries of a list of names; undefined for any other value, which is refused later. */
function nameList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = (value as unknown[]).map((entry) =>
    typeof entry === "string" ? entry.trim() : "",
  );
  return entries.every((entry) => entry !== "") ? entries : undefined;
}

/**
 * Whether `override` replaces the tools beneath it: with noTools, or a `tools` list of plain names or
 * [] (not only edits).
 */
function replacesTools(override: DefinitionFrontmatter): boolean {
  if (override.noTools === true) return true;
  if (!Array.isArray(override.tools)) return false;
  const entries = normalizedToolNames(override.tools);
  return entries.length === 0 || entries.some((entry) => !isArrayModifier(entry));
}

/** Overlay `override` on `base`: plain fields replace, list fields may use +name / -name edits. */
export function composeFrontmatter(
  base: DefinitionFrontmatter | undefined,
  override: DefinitionFrontmatter,
  definitionName: string,
): DefinitionFrontmatter {
  validateArrayFields(override, (field, reason) => {
    throw new Error(`agent ${definitionName} field ${field}: ${reason}`);
  });
  const effective: DefinitionFrontmatter = { ...base, ...override };
  // Who writes a new tool list expects only those tools, so what adds more from beneath goes too:
  // the plugins here, the extra tools below.
  const replaced = replacesTools(override);
  for (const field of ARRAY_FIELDS) {
    const rawEntries = override[field];
    if (!Array.isArray(rawEntries)) continue;
    const baseEntries = base?.[field];
    if (field === "approvalTools") {
      const { wildcard, names, except } = approvalPolicy(baseEntries, rawEntries);
      effective.approvalTools = [
        ...(wildcard ? [APPROVAL_WILDCARD] : []),
        ...names,
        ...except.map((name) => `-${name}`),
      ];
      continue;
    }
    const entries = field === "tools" ? normalizedToolNames(rawEntries) : rawEntries;
    if (!entries.some(isArrayModifier)) continue;
    if (field === "tools") {
      if (baseEntries === undefined) {
        effective.tools = entries.every(isArrayModifier)
          ? entries
          : applyArrayModifiers([], entries);
        continue;
      }
      const inheritedTools = normalizedToolNames(baseEntries);
      const inheritedRelative = inheritedTools.length > 0 && inheritedTools.every(isArrayModifier);
      if (inheritedRelative && entries.every(isArrayModifier)) {
        effective.tools = [...inheritedTools, ...entries];
        continue;
      }
    }
    const inherited = field === "tools" ? normalizedToolNames(baseEntries) : (baseEntries ?? []);
    effective[field] = applyArrayModifiers(inherited, entries);
  }
  for (const field of UNCHECKED_LIST_FIELDS) {
    if (replaced && override[field] === undefined) delete effective[field];
    const entries = nameList(override[field]);
    if (!entries?.some(isArrayModifier)) continue;
    // An edit that names no plugin stays in the list, so that applying it does not hide it.
    if (field === "plugins" && !entries.every(isPluginEntry)) continue;
    const inherited = replaced || base?.[field] === undefined ? [] : nameList(base[field]);
    // A malformed list beneath stays as it is, so that editing it does not hide the mistake.
    effective[field] = inherited ? applyArrayModifiers(inherited, entries) : base![field];
  }
  return effective;
}

/**
 * The `-name` edits behind the composed tool lists, layer by layer. The lists
 * alone cannot show one that matched nothing, and which names mean the same tool depends on the
 * harness, which a later layer may still set. pi does not read this; claude-launch-args.ts does.
 */
export function composeRemovals(
  base: AgentDefinition | undefined,
  override: DefinitionFrontmatter,
): ListRemoval[] {
  let removals = [...(base?.removals ?? [])];
  // A new tool list drops the extra tools and plugins beneath it; a later "-name" of one is no mistake.
  if (replacesTools(override))
    for (const field of UNCHECKED_LIST_FIELDS)
      for (const name of nameList(base?.frontmatter[field]) ?? []) {
        removals = removals.filter((removal) => removal.field !== field || removal.name !== name);
        removals.push({ field, name, matched: true });
      }
  for (const field of [
    "tools",
    "excludeTools",
    "approvalTools",
    ...UNCHECKED_LIST_FIELDS,
  ] as const) {
    if (override[field] === undefined) continue;
    const extra = (UNCHECKED_LIST_FIELDS as readonly string[]).includes(field);
    // Extra tools and plugins are one name per entry, so a comma is refused rather than split.
    const own = extra
      ? nameList(override[field])
      : normalizedToolNames(override[field] as string[]);
    if (own === undefined) continue;
    const entries = own;
    const inherited = extra
      ? (nameList(base?.frontmatter[field]) ?? [])
      : normalizedToolNames(base?.frontmatter[field] as string[] | undefined);
    const plain = entries.filter((entry) => !isArrayModifier(entry));
    const replaces = plain.length > 0 || entries.length === 0;
    // Extra tools or plugins an earlier layer already removed: removing one again is no mistake. The other
    // lists keep only what the layer itself matched, which their launch checks rely on.
    const gone = new Set(
      removals
        .filter((each) => extra && each.field === field && each.matched)
        .map((each) => each.name),
    );
    if (replaces) removals = removals.filter((removal) => removal.field !== field);
    // Edits of the default set stay in `tools` itself.
    else if (field === "tools" && inherited.every(isArrayModifier) && !isClosedEmpty(base))
      continue;
    const present = new Set(replaces ? plain : inherited);
    for (const entry of entries.filter(isArrayModifier)) {
      const name = entry.slice(1).trim();
      removals = removals.filter((removal) => removal.field !== field || removal.name !== name);
      if (entry[0] === "+") present.add(name);
      else removals.push({ field, name, matched: present.delete(name) || gone.has(name) });
    }
  }
  return removals;
}

/** `tools: []`, which grants nothing, as opposed to no `tools` field. */
const isClosedEmpty = (definition: AgentDefinition | undefined): boolean =>
  definition?.frontmatter.tools !== undefined &&
  normalizedToolNames(definition.frontmatter.tools).length === 0;

const approvalPolicyOf = (frontmatter: DefinitionFrontmatter): ApprovalPolicy =>
  approvalPolicy(undefined, frontmatter.approvalTools ?? []);

/**
 * The tool names gated for the owner's approval, with `+name`/`-name` edits applied. Holds `"*"`
 * when the definition does, until `expandApprovalTools` replaced it.
 */
export function approvalToolNames(frontmatter: DefinitionFrontmatter): string[] {
  const { wildcard, names } = approvalPolicyOf(frontmatter);
  return wildcard ? [APPROVAL_WILDCARD, ...names] : names;
}

/**
 * Why `"*"` in `approvalTools` cannot be used in this definition, else undefined. Judged on the
 * composed definition: an overlay may add `"*"` to a base that lists its `tools`. A Claude Code
 * definition is not judged here: any `approvalTools` is refused for it (launch-args.ts).
 */
export function approvalWildcardProblem(definition: AgentDefinition): string | undefined {
  const { frontmatter } = definition;
  // A neutral definition refuses "*" itself (neutral-definitions.ts).
  if (frontmatter.harness === "claude" || frontmatter.harness === "any") return undefined;
  if (!approvalPolicyOf(frontmatter).wildcard) return undefined;
  const tools = normalizedToolNames(frontmatter.tools);
  if (frontmatter.tools !== undefined && !(tools.length > 0 && tools.every(isArrayModifier)))
    return undefined;
  return `agent ${definition.name} field approvalTools: "*" means every tool the owner holds that this agent is not granted, but what this agent is granted cannot be listed: tools is ${frontmatter.tools === undefined ? "not set" : 'only "+" and "-" entries'}. List the granted tools by plain name in tools (tools: [] grants none), or name the gated tools in approvalTools instead of "*".`;
}

/**
 * Replaces `"*"` in `approvalTools` by exact names: the tools the owner holds, minus what the child
 * is granted, `excludeTools` and the `-name` entries beside `"*"`. A tool the owner holds only
 * behind its own owner's approval is included and reported: approving it passes up (#403). Without
 * `"*"` the definition is returned as it is. `ownerTools` is asked only when needed; undefined
 * means this owner cannot list its tools.
 */
export function expandApprovalTools(
  definition: AgentDefinition,
  input: { ownerTools: () => OwnerTools | undefined; requiredTools: readonly string[] },
): { definition: AgentDefinition; expansion?: ApprovalExpansion } {
  const { frontmatter } = definition;
  const policy = approvalPolicyOf(frontmatter);
  if (!policy.wildcard || frontmatter.harness === "claude") return { definition };
  const problem = approvalWildcardProblem(definition);
  if (problem) throw new Error(problem);
  const owner = input.ownerTools();
  if (!owner)
    throw new Error(
      `agent ${definition.name} field approvalTools: "*" means every tool the owner holds, and this owner (a Claude Code session) cannot list its tools for a pi agent. Name the gated tools in approvalTools instead of "*".`,
    );
  const settled = [
    ...normalizedToolNames(frontmatter.tools),
    ...input.requiredTools,
    ...normalizedToolNames(frontmatter.excludeTools),
    ...policy.except,
    ...policy.names,
  ];
  const candidates = [...new Set(owner.held)].filter(
    (name) => !settled.some((pattern) => matchesToolPattern(pattern, name)),
  );
  const unusable = candidates.filter((name) => UNUSABLE_TOOL_NAME.test(name));
  const usable = candidates.filter((name) => !unusable.includes(name));
  const gated = [...policy.names, ...usable];
  const ownerGated = gated.filter((name) => owner.gated.includes(name));
  return {
    definition: { ...definition, frontmatter: { ...frontmatter, approvalTools: gated } },
    expansion: { gated, ownerGated, unusable },
  };
}

/**
 * The cause when a gated name is also granted or excluded, naming both fields, else undefined. A
 * tool is granted (a plain or `+` entry of `tools`, or a required pelegate tool), excluded
 * (`excludeTools`, a `-` entry of `tools`) or approval-gated, never two of them. With no `tools`
 * field the default set cannot be listed, so only the explicit fields are checked; the gate holds
 * such a call whether or not pi also has the tool by default. `"*"` never conflicts: what it stands
 * for leaves granted and excluded tools out.
 */
export function approvalConflict(
  frontmatter: DefinitionFrontmatter,
  requiredTools: readonly string[],
): string | undefined {
  const gated = approvalPolicyOf(frontmatter).names;
  if (gated.length === 0) return undefined;
  const tools = normalizedToolNames(frontmatter.tools);
  const grantedPatterns = tools
    .filter((tool) => tool[0] !== "-")
    .map((tool) => tool.replace(/^\+/u, ""));
  const excludedPatterns = [
    ...normalizedToolNames(frontmatter.excludeTools),
    ...tools.filter((tool) => tool[0] === "-").map((tool) => tool.slice(1)),
  ];
  for (const name of gated) {
    if (requiredTools.includes(name))
      return `${JSON.stringify(name)} is also a required pelegate tool of every child, which is always granted. A tool is granted or approval-gated, not both: remove it from approvalTools.`;
    if (grantedPatterns.some((pattern) => matchesToolPattern(pattern, name)))
      return `${JSON.stringify(name)} is also granted in the tools field. A tool is granted or approval-gated, not both: remove it from tools to gate it, or from approvalTools to grant it.`;
    if (excludedPatterns.some((pattern) => matchesToolPattern(pattern, name)))
      return `${JSON.stringify(name)} is also excluded (excludeTools or a "-" entry of tools). A tool is excluded or approval-gated, not both: remove it from the exclusion to gate it, or from approvalTools to keep it excluded.`;
  }
  return undefined;
}

export function bodyModeOf(frontmatter: DefinitionFrontmatter): BodyMode {
  return frontmatter.bodyMode === "append" ? "append" : "replace";
}

export function mergeBody(base: string, override: string, mode: BodyMode): string {
  if (!override) return base;
  if (mode === "append" && base) return `${base}\n\n${override}`;
  return override;
}

/** Fills the defaults every reader of a listed definition relies on: enabled, and the pi harness. */
export function withDefaults(definition: AgentDefinition): ResolvedDefinition {
  return {
    ...definition,
    frontmatter: {
      ...definition.frontmatter,
      enabled: definition.frontmatter.enabled ?? true,
      harness: definition.frontmatter.harness ?? "pi",
    },
  };
}

export const definitionEnabled = (definition: AgentDefinition): boolean =>
  definition.frontmatter.enabled !== false;

export function summarize(definition: ResolvedDefinition): DefinitionSummary {
  const { description, model, harness } = definition.frontmatter;
  return {
    name: definition.name,
    ...(typeof description === "string" ? { description } : {}),
    origin: definition.origin,
    enabled: definitionEnabled(definition),
    harness,
    ...(typeof model === "string" && model.trim() ? { model } : {}),
  };
}

export function configuredModel(frontmatter: DefinitionFrontmatter): string | undefined {
  return typeof frontmatter.model === "string" && frontmatter.model.trim()
    ? frontmatter.model
    : undefined;
}

export function configuredThinking(definition: AgentDefinition): ThinkingLevel | undefined {
  const configured = definition.frontmatter.thinking;
  if (configured === false) return "off";
  if (typeof configured !== "string") return undefined;
  const level = VALID_THINKING_LEVELS.find((candidate) => candidate === configured);
  if (!level)
    throw new Error(
      `agent ${definition.name} has invalid thinking level ${JSON.stringify(configured)}. Use one of ${VALID_THINKING_LEVELS.join(", ")}.`,
    );
  return level;
}

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return THINKING_LEVELS.has(value);
}

// ---- tool policy -------------------------------------------------------------------------------

export interface ConfiguredToolPolicy {
  mode: "inherit" | "relative" | "explicit";
  explicit: boolean;
  tools: string[];
  excluded: string[];
}

export function configuredToolPolicy(
  definition: AgentDefinition,
  requiredTools: readonly string[],
  namePrefix = "",
): ConfiguredToolPolicy {
  const configured = normalizedToolNames(definition.frontmatter.tools);
  const relative =
    definition.frontmatter.tools !== undefined &&
    configured.length > 0 &&
    configured.every(isArrayModifier);
  const mode: ConfiguredToolPolicy["mode"] =
    definition.frontmatter.tools === undefined ? "inherit" : relative ? "relative" : "explicit";
  const required = new Set(requiredTools);
  const terminal = new Map<string, boolean>();
  if (relative)
    for (const operation of configured) terminal.set(operation.slice(1), operation[0] === "-");
  const removed = [...terminal]
    .filter(([, isRemoved]) => isRemoved)
    .flatMap(([name]) => removedToolNames(name, namePrefix));
  const forbiddenRequired = removed.find((name) => required.has(name));
  if (forbiddenRequired)
    throw new Error(
      `agent ${definition.name} tools modifier cannot remove required tool ${JSON.stringify(forbiddenRequired)}. Delete that "-" entry from the definition's tools.`,
    );
  const named = normalizedToolNames(definition.frontmatter.excludeTools).flatMap((name) =>
    removedToolNames(name, namePrefix),
  );
  const excludedRequired = named.find((name) => required.has(name));
  if (excludedRequired)
    throw new Error(requiredRemovalProblem(definition, excludedRequired, namePrefix));
  const excluded = [...new Set([...named, ...removed])];
  for (const pattern of excluded) {
    if (!pattern.includes("*")) continue;
    const matched = requiredTools.find((tool) => matchesToolPattern(pattern, tool));
    if (matched)
      throw new Error(
        `agent ${definition.name} excludeTools pattern ${JSON.stringify(pattern)} matches required tool ${JSON.stringify(matched)}; required tools cannot be excluded by patterns. Narrow the pattern in excludeTools.`,
      );
  }
  return {
    mode,
    explicit: mode === "explicit",
    tools: configured.filter((tool) => !isArrayModifier(tool) && !required.has(tool)),
    excluded,
  };
}

export function toolPolicyAllowsName(
  policy: ConfiguredToolPolicy,
  requiredTools: ReadonlySet<string>,
  name: string,
): boolean {
  if (requiredTools.has(name)) return true;
  if (policy.excluded.some((pattern) => matchesToolPattern(pattern, name))) return false;
  return (
    policy.mode !== "explicit" || policy.tools.some((pattern) => matchesToolPattern(pattern, name))
  );
}

/** A `-delegate_agent` entry that is the last word on the tool, in `tools` or in an override's edit. */
function delegationRemoved({ frontmatter, removals }: AgentDefinition): boolean {
  const edit = normalizedToolNames(frontmatter.tools)
    .filter((entry) => isArrayModifier(entry) && entry.slice(1).trim() === DELEGATION_TOOL)
    .at(-1);
  return (
    edit?.startsWith("-") === true ||
    (removals ?? []).some(({ field, name }) => field === "tools" && name === DELEGATION_TOOL)
  );
}

/** Whether the definition may delegate onward: it lists agents and nothing takes delegate_agent away. */
export function definitionDelegationEnabled(definition: AgentDefinition): boolean {
  const { agents, tools: configured, excludeTools, noTools } = definition.frontmatter;
  if ((agents?.length ?? 0) === 0) return false;
  const tools = normalizedToolNames(configured);
  if (normalizedToolNames(excludeTools).includes(DELEGATION_TOOL)) return false;
  if (delegationRemoved(definition)) return false;
  if (
    noTools === true &&
    !tools.includes(`+${DELEGATION_TOOL}`) &&
    !tools.includes(DELEGATION_TOOL)
  )
    return false;
  if (configured === undefined) return true;
  const policy = configuredToolPolicy(definition, []);
  if (policy.mode === "relative") return toolPolicyAllowsName(policy, new Set(), DELEGATION_TOOL);
  return tools.length > 0;
}

/** A definition at the depth limit: no agents list and no delegation tool, so it cannot delegate. */
export function asLeaf(definition: AgentDefinition): AgentDefinition {
  const { agents: _agents, ...frontmatter } = definition.frontmatter;
  if (frontmatter.tools !== undefined)
    frontmatter.tools = normalizedToolNames(frontmatter.tools).filter(
      (tool) => tool !== DELEGATION_TOOL && tool.replace(/^\+\s*/u, "") !== DELEGATION_TOOL,
    );
  const { delegationDenied: _denied, ...rest } = definition;
  return { ...rest, frontmatter };
}

// ---- context inheritance -----------------------------------------------------------------------

export interface ContextInheritance {
  global: boolean;
  ancestor: boolean;
  project: boolean;
}

/** Project context implies global and ancestor context unless a flag says otherwise. */
export function contextInheritance(definition: AgentDefinition): ContextInheritance {
  const f = definition.frontmatter;
  const project = f.inheritProjectContext === true;
  const global =
    f.inheritGlobalContext === true || (f.inheritGlobalContext === undefined && project);
  const ancestor =
    f.inheritAncestorContext === true || (f.inheritAncestorContext === undefined && project);
  return { global, ancestor, project };
}
