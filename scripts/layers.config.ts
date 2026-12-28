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
 * The packages checked, by directory name under `packages/`. A package may import only the packages
 * listed for it (`PACKAGE_DEPS`), and only through their `exports` map.
 */
export const PACKAGES: Record<string, { npmName: string }> = {
  pelegate: { npmName: "@jszaday/pelegate" },
  "pi-pelegate": { npmName: "@jszaday/pi-pelegate" },
};

/** Package boundary: nothing in `pelegate` imports `pi-pelegate` or pi; `pi-pelegate` imports `pelegate`. */
export const PACKAGE_DEPS: Record<string, string[]> = {
  pelegate: [],
  "pi-pelegate": ["pelegate"],
};

/**
 * `<package>/<path relative to that package's src/>` to layer. A trailing "/" is a directory prefix,
 * otherwise an exact file. First match wins. Files matching nothing fail the check.
 */
export const LAYER_PATHS: Record<string, string[]> = {
  // ---- pelegate: the host-neutral runtime, CLI and experimental Claude Code integration ----
  settings: ["pelegate/settings/"],
  ports: ["pelegate/ports/"],
  kinds: ["pelegate/kinds/"],
  backend: ["pelegate/backend/"],
  store: ["pelegate/store/"],
  journal: ["pelegate/journal/"],
  definitions: ["pelegate/definitions/"],
  core: ["pelegate/core/"],
  services: ["pelegate/services/"],
  presentation: ["pelegate/presentation/"],
  tools: ["pelegate/tools/"],
  "child-tools": ["pelegate/child-tools/"],
  // The Claude Code child's file queues and ChildSession; listed before `adapters` (first match wins).
  "claude-adapters": [
    "pelegate/adapters/claude-queue.ts",
    "pelegate/adapters/claude-queue.test.ts",
    "pelegate/adapters/claude-child-session.ts",
    "pelegate/adapters/claude-child-session.test.ts",
    "pelegate/adapters/claude-owner-notifier.ts",
    "pelegate/adapters/claude-owner-notifier.test.ts",
    "pelegate/adapters/claude-owner-view.ts",
    "pelegate/adapters/claude-owner-view.test.ts",
  ],
  adapters: ["pelegate/adapters/"],
  // The CLI's entry and the only CLI file that reads process.env; listed before `cli` because the
  // first match wins.
  "cli-root": ["pelegate/cli/main.ts"],
  // The runtime half, imported only for the commands that need one (#149); it takes the Env record.
  "cli-session-root": ["pelegate/cli/session-main.ts"],
  // The delegated-child half of the CLI's composition (its hooks, its MCP server), with fake-able
  // dependencies (no process.env).
  "cli-child-root": [
    "pelegate/cli/child-main.ts",
    "pelegate/cli/child-main.test.ts",
    "pelegate/cli/child-mcp.ts",
  ],
  // The Claude Code owner's composition, with fake-able dependencies (no process.env).
  "cli-owner-root": ["pelegate/cli/owner-main.ts", "pelegate/cli/owner-main.test.ts"],
  // A person's session's `hook prompt` and `hook stop`: the owner's files and nothing else.
  "cli-owner-hook-root": ["pelegate/cli/owner-hook.ts", "pelegate/cli/owner-hook.test.ts"],
  // Claude Code's status line command: one file and its text, loaded every few seconds.
  "cli-status-line-root": ["pelegate/cli/status-line.ts"],
  // The MCP adapter over the tool definitions; listed before `cli` for the same reason.
  "cli-mcp-tools": ["pelegate/cli/mcp-tools.ts"],
  cli: ["pelegate/cli/"],
  // The host-neutral owner side (stores, OwnerSide) that the pi owner root and the CLI owner both build.
  "owner-side": ["pelegate/runtime/owner-side.ts"],
  // `pelegate/experimental/claude`: the experimental Claude Code integration's public surface.
  experimental: ["pelegate/experimental/"],
  // ---- pi-pelegate: the pi extension ----
  commands: ["pi-pelegate/commands/"],
  ui: ["pi-pelegate/ui/"],
  "pi-adapters": ["pi-pelegate/adapters/"],
  "pi-roots": [
    "pi-pelegate/index.ts",
    "pi-pelegate/runtime/owner-root.ts",
    "pi-pelegate/runtime/child-root.ts",
  ],
};

// Neutral presentation: formatting shared by the tool layers. No pi: pelegate has no pi dependency.
const presentation = {
  imports: ["ports", "settings", "kinds"],
  node: false,
  pi: "none",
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
    imports: ["ports", "settings", "kinds", "journal"],
    node: true,
    pi: "none",
    typebox: "any",
    env: false,
    otherPackages: false,
  },
  // The change-journal format, writer and tail reader (docs/design-mailbox-journal.md). Its own
  // layer, not `store/`: it is pure frame logic plus a small file-system port, it needs nothing
  // from ports or kinds, and keeping store imports out keeps the dependency one way: `store/` imports
  // this layer (the journal lock's owner checks, the migration's lock adapter, and from slice 6 the
  // notice hook), never the reverse. Nothing outside `store/` imports it yet.
  journal: {
    imports: [],
    node: true,
    pi: "none",
    typebox: "none",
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
  // pi-pelegate's slash commands and status widget: pi types only, over pelegate's ports and formatting.
  commands: {
    ...presentation,
    pi: "type",
    imports: ["ports", "settings", "presentation"],
  },
  ui: { ...presentation, pi: "type", imports: ["ports", "settings", "presentation"] },
  // pelegate's host-neutral adapters (node, clock, ids, neutral definition source): no pi. They may
  // import `journal` (pure, imports nothing) for the one host-identifier rule.
  adapters: {
    imports: ["ports", "settings", "kinds", "journal"],
    node: true,
    pi: "none",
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
  // The CLI entry: reads the environment, answers what needs no runtime and imports the module that
  // runs the command.
  "cli-root": {
    imports: [
      "store",
      "core",
      "adapters",
      "cli",
      "cli-child-root",
      "cli-owner-hook-root",
      "cli-status-line-root",
      "cli-session-root",
    ],
    node: true,
    pi: "none",
    typebox: "none",
    env: true,
    otherPackages: false,
  },
  // The CLI's runtime composition: wires the same concrete runtime as the owner root, minus pi.
  "cli-session-root": {
    imports: [
      "definitions",
      "settings",
      "ports",
      "kinds",
      "backend",
      "store",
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
    env: false,
    otherPackages: false,
  },
  // A person's session's turn hooks: files only, loaded in every turn.
  "cli-owner-hook-root": {
    imports: ["claude-adapters"],
    node: true,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  // The status line command: a fresh process every few seconds, so nothing heavier than these.
  "cli-status-line-root": {
    imports: ["claude-adapters", "presentation"],
    node: false,
    pi: "none",
    typebox: "none",
    env: false,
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
  // pi-pelegate's adapters over pi's API; they may import pelegate's ports, settings and kinds.
  "pi-adapters": {
    imports: ["ports", "settings", "kinds"],
    node: true,
    pi: "any",
    typebox: "any",
    env: true,
    otherPackages: false,
  },
  // The experimental Claude Code surface: a barrel over the Claude adapters and launch code.
  experimental: {
    imports: ["claude-adapters", "core"],
    node: false,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  // pi-pelegate's composition roots: the pi extension entry and the owner and child roots.
  "pi-roots": {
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
      "pi-adapters",
      "owner-side",
      "pi-roots",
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

/** Package specifier prefixes treated as "pi". pelegate's layers all forbid them (the package boundary). */
export const PI_PACKAGES = ["@earendil-works/pi-"];
export const TYPEBOX_PACKAGES = ["typebox"];

/**
 * test/support/** is a test-only layer that may import anything (the HC fake lives there).
 * The reverse is forbidden: nothing under src/ may import from a directory named here.
 */
export const TEST_ONLY_DIRS = ["test"];
