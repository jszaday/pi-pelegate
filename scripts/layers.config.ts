// Single source of truth for the architecture checks (plan section 2).
// Amend the layer table or edge table here; check-layers.ts reads only this file.

export type Strictness = "none" | "type" | "any";

export interface LayerRule {
  /** Layers whose files this layer may import (value or type). Own layer is always allowed. */
  imports: string[];
  /** Layers importable only via `import type` / `export type`. */
  typeImports?: string[];
  node: boolean;
  pi: Strictness;
  typebox: Strictness;
  /** May read `process.env`. */
  env: boolean;
  /** Any non-node, non-pi, non-typebox package. */
  otherPackages: boolean;
  /** Only type declarations and type imports/exports allowed in files of this layer. */
  typesOnly?: boolean;
}

/**
 * Path (relative to src/) to layer. A trailing "/" is a directory prefix, otherwise an exact file.
 * First match wins. Files matching nothing fail the check.
 */
export const LAYER_PATHS: Record<string, string[]> = {
  settings: ["settings/"],
  ports: ["ports/"],
  kinds: ["kinds/"],
  backend: ["backend/"],
  store: ["store/"],
  definitions: ["definitions/"],
  core: ["core/"],
  services: ["services/"],
  presentation: ["presentation/"],
  tools: ["tools/"],
  "child-tools": ["child-tools/"],
  commands: ["commands/"],
  ui: ["ui/"],
  // The Claude Code child's file queues and ChildSession; listed before `adapters` (first match wins).
  "claude-adapters": [
    "adapters/claude-queue.ts",
    "adapters/claude-queue.test.ts",
    "adapters/claude-child-session.ts",
    "adapters/claude-child-session.test.ts",
    "adapters/claude-owner-notifier.ts",
    "adapters/claude-owner-notifier.test.ts",
  ],
  adapters: ["adapters/"],
  // The CLI's composition root; listed before `cli` because the first match wins.
  "cli-root": ["cli/main.ts"],
  // The delegated-child half of the CLI's composition, with fake-able dependencies (no process.env).
  "cli-child-root": ["cli/child-main.ts", "cli/child-main.test.ts"],
  // The Claude Code owner's composition, with fake-able dependencies (no process.env).
  "cli-owner-root": ["cli/owner-main.ts", "cli/owner-main.test.ts"],
  // The MCP adapter over the tool definitions; listed before `cli` for the same reason.
  "cli-mcp-tools": ["cli/mcp-tools.ts"],
  cli: ["cli/"],
  // The pi-free owner side (stores, OwnerSide) that the pi owner root and the CLI owner both build.
  "owner-side": ["runtime/owner-side.ts"],
  roots: ["index.ts", "runtime/owner-root.ts", "runtime/child-root.ts"],
};

const presentation = {
  imports: ["ports", "settings", "kinds"],
  node: false,
  pi: "type",
  typebox: "any",
  env: false,
  otherPackages: false,
} satisfies LayerRule;

export const LAYER_RULES: Record<string, LayerRule> = {
  settings: {
    imports: [],
    node: true,
    pi: "none",
    typebox: "any",
    env: false,
    otherPackages: false,
  },
  ports: {
    imports: [],
    typeImports: ["settings"],
    node: false,
    pi: "none",
    typebox: "type",
    env: false,
    otherPackages: false,
    typesOnly: true,
  },
  kinds: {
    imports: [],
    typeImports: ["ports", "settings"],
    node: false,
    pi: "none",
    typebox: "any",
    env: false,
    otherPackages: false,
  },
  backend: {
    imports: ["ports", "settings"],
    node: true,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  store: {
    imports: ["ports", "settings", "kinds"],
    node: true,
    pi: "none",
    typebox: "any",
    env: false,
    otherPackages: false,
  },
  definitions: {
    imports: ["ports", "settings"],
    node: true,
    pi: "none",
    typebox: "any",
    env: false,
    otherPackages: false,
  },
  core: {
    imports: ["ports", "kinds"],
    typeImports: ["settings"],
    node: false,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  services: {
    imports: ["core", "ports", "settings", "kinds"],
    node: false,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  presentation: { ...presentation },
  tools: {
    ...presentation,
    imports: ["ports", "settings", "kinds", "presentation"],
  },
  "child-tools": {
    ...presentation,
    imports: ["ports", "settings", "kinds", "presentation"],
  },
  commands: { ...presentation, imports: ["ports", "settings", "presentation"] },
  ui: { ...presentation, imports: ["ports", "settings", "presentation"] },
  adapters: {
    imports: ["ports", "settings", "kinds"],
    node: true,
    pi: "any",
    typebox: "any",
    env: true,
    otherPackages: false,
  },
  // CLI modules besides the root: pure parsing, formatting and orchestration over ports. They take
  // the service interfaces and the Env record by injection and never touch pi.
  cli: {
    imports: ["ports", "settings"],
    typeImports: ["claude-adapters"],
    node: true,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  // Adapts the extension's ToolDefs to MCP. Reuses tools/ (pi-free) and validates arguments with
  // typebox as pi does for the extension; still no pi and no `process.env`.
  "cli-mcp-tools": {
    imports: ["ports", "settings", "presentation", "tools", "child-tools"],
    typeImports: ["cli"],
    node: false,
    pi: "none",
    typebox: "any",
    env: false,
    otherPackages: false,
  },
  // Reads and writes the child's mailbox directory through the store's atomic file helpers; no pi,
  // no `process.env`. The hook modules in `cli` see only its types.
  "claude-adapters": {
    imports: ["ports", "settings", "kinds", "store"],
    node: true,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  // The CLI composition root: wires the same concrete runtime as the owner root, minus pi.
  "cli-root": {
    imports: [
      "settings",
      "ports",
      "kinds",
      "backend",
      "store",
      "core",
      "services",
      "adapters",
      "cli",
      "cli-mcp-tools",
      "cli-child-root",
      "cli-owner-root",
      "claude-adapters",
    ],
    node: true,
    pi: "none",
    typebox: "none",
    env: true,
    otherPackages: false,
  },
  // The delegated-child composition: the same concrete runtime as the pi child root, minus pi.
  "cli-child-root": {
    imports: [
      "settings",
      "ports",
      "kinds",
      "store",
      "services",
      "claude-adapters",
      "adapters",
      "cli",
      "cli-mcp-tools",
    ],
    node: true,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  // The owner side is host-neutral: services over the stores and tool registries, no pi, no env.
  "owner-side": {
    imports: [
      "settings",
      "ports",
      "kinds",
      "store",
      "definitions",
      "core",
      "services",
      "tools",
      "child-tools",
    ],
    node: true,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  // The Claude Code owner composition: the same OwnerSide as the pi owner root, minus pi.
  "cli-owner-root": {
    imports: [
      "settings",
      "ports",
      "kinds",
      "store",
      "definitions",
      "services",
      "claude-adapters",
      "adapters",
      "cli",
      "cli-mcp-tools",
      "owner-side",
    ],
    node: true,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  roots: {
    imports: [
      "settings",
      "ports",
      "kinds",
      "backend",
      "store",
      "definitions",
      "core",
      "services",
      "presentation",
      "tools",
      "child-tools",
      "commands",
      "ui",
      "adapters",
      "owner-side",
      "roots",
    ],
    node: true,
    pi: "any",
    typebox: "any",
    env: true,
    otherPackages: true,
  },
};

/**
 * Narrow allowance for constant tables in ports/ (e.g. the HC method-name table).
 * Paths relative to src/. Listed files may hold runtime exports; they still obey the import rules.
 */
export const PORT_VALUE_ALLOWLIST: string[] = [];

/** Package specifier prefixes treated as "pi". */
export const PI_PACKAGES = ["@earendil-works/pi-"];
export const TYPEBOX_PACKAGES = ["typebox"];

/**
 * test/support/** is a test-only layer that may import anything (the HC fake lives there).
 * The reverse is forbidden: nothing under src/ may import from a directory named here.
 */
export const TEST_ONLY_DIRS = ["test"];
