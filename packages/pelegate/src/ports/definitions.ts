// Agent definition ports. DefinitionCatalog is implemented in definitions/ (file discovery and
// frontmatter parsing, ported from pi-herdsman agent-definitions.ts without coordinator roles);
// DefinitionSource is the pi-dependent part, implemented in adapters/ (amendment A3).

/** Frontmatter keys pelegate understands, as in herdsman's `Frontmatter`. Unknown keys are kept. */
export interface DefinitionFrontmatter {
  description?: string;
  enabled?: boolean;
  model?: string;
  /** Which program runs the child: pi (default), Claude Code or FreeHand. */
  harness?: "pi" | "claude" | "freehand";
  /**
   * Harness freehand: the command policy of the child's `pre_bash` hook. `off` allows everything;
   * the default refuses writes outside the working directory and network tools; a mapping switches
   * each rule (`network: allow`, `writes: allow`).
   */
  freehandPolicy?: "default" | "off" | { network?: "deny" | "allow"; writes?: "confine" | "allow" };
  thinking?: string | false;
  tools?: string[];
  excludeTools?: string[];
  noTools?: boolean;
  noBuiltinTools?: boolean;
  skills?: string[];
  noSkills?: boolean;
  extensions?: string[];
  noExtensions?: boolean;
  /** Definitions this agent may delegate to. */
  agents?: string[];
  inheritGlobalContext?: boolean;
  inheritProjectContext?: boolean;
  [key: string]: unknown;
}

export type DefinitionOrigin = "builtin" | "global" | "project";

export interface AgentDefinition {
  name: string;
  /** Absolute path of the file that defined it last (after overrides). */
  path: string;
  origin: DefinitionOrigin;
  frontmatter: DefinitionFrontmatter;
  body: string;
}

/** A compact row for `list_agents` and the roster in tool guidance. */
export interface DefinitionSummary {
  name: string;
  description?: string;
  origin: DefinitionOrigin;
  enabled: boolean;
  /** The program that runs the child; pi when the definition does not say. */
  harness: "pi" | "claude" | "freehand";
  model?: string;
}

/** A definition as the catalog lists it: `enabled` and `harness` are resolved, so readers need no default of their own. */
export type ResolvedDefinition = AgentDefinition & {
  frontmatter: Required<Pick<DefinitionFrontmatter, "enabled" | "harness">>;
};

export interface DefinitionListing {
  definitions: ResolvedDefinition[];
  /** Cause-and-action messages for files that were skipped. */
  warnings: string[];
}

export interface LaunchPlanOptions {
  cwd: string;
  /** Assignment model override, already checked against `delegation.allowedAgentModels`. */
  model?: string;
  thinking?: string;
}

/**
 * The definition's contribution to `terminal.run` argv (design section 4.3: "...definition args").
 * Prompt files are written private to the user; `dispose` removes them after the child started.
 */
export interface LaunchPlan {
  args: string[];
  dispose(): Promise<void>;
}

export interface DefinitionCatalog {
  /** Discover definitions visible from `cwd`, project ones only when the project is trusted. */
  list(cwd: string, signal?: AbortSignal): Promise<DefinitionListing>;
  /** One enabled definition by name, or undefined. */
  get(name: string, cwd: string, signal?: AbortSignal): Promise<AgentDefinition | undefined>;
  /** Build launch arguments for `definition`. */
  plan(definition: AgentDefinition, options: LaunchPlanOptions): Promise<LaunchPlan>;
}

/** A context file (AGENTS.md style) pi would load for a cwd, classified relative to the project. */
export interface ContextFileRef {
  path: string;
  /** `global` lives in pi's agent dir, `project` inside the project root, `ancestor` above it. */
  kind: "global" | "project" | "ancestor";
}

export interface SkillRef {
  name: string;
  path: string;
}

/** The pi-dependent inputs to definition loading. */
export interface DefinitionSource {
  /** Directories to search, lowest precedence first. `project` is absent when untrusted. */
  roots(cwd: string): { builtin: string; global: string; project?: string };
  /** Resolve skill names through pi's skill loader. Unknown names are left out. */
  resolveSkills(names: readonly string[], cwd: string): Promise<SkillRef[]>;
}
