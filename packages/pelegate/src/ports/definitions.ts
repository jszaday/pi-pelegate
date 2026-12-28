// Agent definition ports. DefinitionCatalog is implemented in definitions/ (file discovery and
// frontmatter parsing, ported from pi-herdsman agent-definitions.ts without coordinator roles);
// DefinitionSource is the pi-dependent part, implemented in adapters/ (amendment A3).

/** The program that runs a child. */
export type Harness = "pi" | "claude";

/** Frontmatter keys pelegate understands, as in herdsman's `Frontmatter`. Unknown keys are kept. */
export interface DefinitionFrontmatter {
  description?: string;
  enabled?: boolean;
  model?: string;
  /**
   * Which program runs the child: pi (default) or Claude Code. `any` is translated to one of them
   * before launch (definitions/neutral-definitions.ts).
   */
  harness?: "pi" | "claude" | "any";
  thinking?: string | false;
  tools?: string[];
  excludeTools?: string[];
  /**
   * Tools gated for the owner's approval (#235): the model can call them, and each call is held
   * until the owner decides. Exact names; composes with `+name`/`-name` like `tools`. `"*"` alone
   * stands for every tool the owner holds that the child is not granted (#377).
   */
  approvalTools?: string[];
  noTools?: boolean;
  noBuiltinTools?: boolean;
  /** `harness: any` only (#472): more tools on one harness, by that harness's exact names. */
  piTools?: string[];
  claudeTools?: string[];
  skills?: string[];
  noSkills?: boolean;
  extensions?: string[];
  noExtensions?: boolean;
  /** Definitions this agent may delegate to. */
  agents?: string[];
  /** Claude Code plugins the child runs with, as exact `name@marketplace` ids; none when absent. */
  plugins?: string[];
  inheritGlobalContext?: boolean;
  inheritProjectContext?: boolean;
  [key: string]: unknown;
}

export type DefinitionOrigin = "builtin" | "global" | "project";

/** One `-name` edit that an overlay made to a tool list. */
export interface ListRemoval {
  field: "tools" | "excludeTools" | "approvalTools" | "piTools" | "claudeTools" | "plugins";
  name: string;
  /** Whether the list had that exact name. */
  matched: boolean;
}

export interface AgentDefinition {
  name: string;
  /** Absolute path of the file that defined it last (after overrides). */
  path: string;
  origin: DefinitionOrigin;
  frontmatter: DefinitionFrontmatter;
  body: string;
  /** The removals behind the composed lists, for a harness that gives a tool more than one name. */
  removals?: readonly ListRemoval[];
  /** Set by the translation when it dropped `agents` from a definition that may not delegate. */
  delegationDenied?: boolean;
  /** Set by the translation to pi: the `piTools` names, which only the child can check. */
  extraTools?: readonly string[];
  /** Set by the translation to pi: the tier word that `model` was resolved from. */
  modelTier?: string;
}

/** What decides the model that a tier word of a neutral definition stands for on pi. */
export interface TierChoice {
  /** `delegation.piModelTiers`: entries `tier=provider/id`, the last one of a tier wins. */
  tiers?: readonly string[];
  /** Resume: the tier the agent was launched with and the model it ran, which stands for it. */
  kept?: { tier: string; model: string };
  /** The assignment or its record names the model, so the definition's needs no entry. */
  chosen?: boolean;
}

/** A definition translated to the harness that runs it, or every rule that stops that. */
export type Translation = { definition: AgentDefinition } | { problems: string[] };

/** A compact row for `list_agents` and the roster in tool guidance. */
export interface DefinitionSummary {
  name: string;
  description?: string;
  origin: DefinitionOrigin;
  enabled: boolean;
  /** The program that runs the child; pi when the definition does not say. */
  harness: Harness | "any";
  /** For `any`: the harness used when a call names none, and those the definition can run on. */
  defaultHarness?: Harness;
  runsOn?: readonly Harness[];
  model?: string;
}

/** A definition as the catalog lists it: `enabled` and `harness` are resolved, so readers need no default of their own. */
export type ResolvedDefinition = AgentDefinition & {
  frontmatter: Required<Pick<DefinitionFrontmatter, "enabled" | "harness">>;
  /** For `harness: any`: the harnesses that can honour every field of it. */
  runsOn?: readonly Harness[];
};

export interface DefinitionListing {
  definitions: ResolvedDefinition[];
  /** Cause-and-action messages for files that were skipped. */
  warnings: string[];
  /**
   * Names left out of `definitions` because a file over one of them could not be applied, and why;
   * absent when there are none.
   */
  refused?: ReadonlyMap<string, DefinitionRefusal>;
}

export interface LaunchPlanOptions {
  cwd: string;
  /** Assignment model override, already checked against `delegation.allowedAgentModels`. */
  model?: string;
  thinking?: string;
}

/** The launching owner's tools, as `approvalTools: ["*"]` sees them (#377). */
export interface OwnerTools {
  /** Its active tools, without pelegate's own. */
  held: readonly string[];
  /** Tools it holds only behind its own owner's approval. */
  gated: readonly string[];
}

/** What `approvalTools: ["*"]` became for one launch (#377). */
export interface ApprovalExpansion {
  /** Every gated name, those the definition lists by name included. */
  gated: string[];
  /** Those of `gated` that the owner needs approval for itself: approving one asks its owner (#403). */
  ownerGated: string[];
  /** Left out: names that cannot be passed to the child as one exact name. */
  unusable: string[];
}

/**
 * The definition's contribution to `terminal.run` argv (design section 4.3: "...definition args").
 * Prompt files are written private to the user; `dispose` removes them after the child started.
 */
export interface LaunchPlan {
  args: string[];
  /**
   * The tools gated for the owner's approval (#235), after `+name`/`-name` edits: the same list
   * that `args` adds to the child's tools, which the child is told so it gates exactly them.
   */
  approvalTools?: string[];
  /** The `piTools` names, which the child is told so it reports any it lacks (#472). */
  extraTools?: string[];
  /** Present when the definition's `approvalTools` held `"*"`: what it became. */
  approvalExpansion?: ApprovalExpansion;
  /** Notes on the definition for the caller, such as a removal that may have no effect. */
  warnings?: string[];
  /**
   * The owner's model as the child's harness spells it, or undefined when the harness cannot run it
   * and the child keeps its own default. Absent when the harness takes the name as it is (pi).
   */
  inheritedModel?(ownerModel: string): string | undefined;
  dispose(): Promise<void>;
}

/** Why a name is not started although a definition of it may exist. */
export interface DefinitionRefusal {
  cause: string;
  action: string;
}

export interface DefinitionCatalog {
  /** Present where some names are refused for `cwd`; `list` leaves those out and warns. */
  refusal?(name: string, cwd: string): Promise<DefinitionRefusal | undefined>;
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
