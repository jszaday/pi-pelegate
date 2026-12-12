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
  pelegate: { npmName: "pelegate" },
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
  ],
  // The FreeHand child's process runner and ChildSession (experimental); before `adapters` for the same reason.
  "freehand-adapters": [
    "pelegate/adapters/freehand-calls.ts",
    "pelegate/adapters/freehand-calls.test.ts",
    "pelegate/adapters/freehand-child-session.ts",
    "pelegate/adapters/freehand-child-session.test.ts",
    "pelegate/adapters/freehand-events.ts",
    "pelegate/adapters/freehand-events.test.ts",
    "pelegate/adapters/freehand-guard.ts",
    "pelegate/adapters/freehand-guard.test.ts",
    "pelegate/adapters/freehand-guard-client.ts",
    "pelegate/adapters/freehand-guard-client.test.ts",
    "pelegate/adapters/freehand-home.ts",
    "pelegate/adapters/freehand-home.test.ts",
    "pelegate/adapters/freehand-policy.ts",
    "pelegate/adapters/freehand-policy.test.ts",
    "pelegate/adapters/freehand-policy-hook.ts",
    "pelegate/adapters/freehand-policy-hook.test.ts",
    "pelegate/adapters/freehand-process.ts",
    "pelegate/adapters/freehand-process.test.ts",
    "pelegate/adapters/freehand-status.ts",
  ],
  // The owner-tool socket (issue #98): the wire protocol is pure and shared with the `tool` client;
  // the server and the socket transport are node adapters. Before `adapters` (first match wins).
  "tool-protocol": [
    "pelegate/adapters/tool-protocol.ts",
    "pelegate/adapters/tool-protocol.test.ts",
  ],
  "tool-adapters": [
    "pelegate/adapters/tool-server.ts",
    "pelegate/adapters/tool-server.test.ts",
    "pelegate/adapters/tool-transport.ts",
  ],
  // The FreeHand owner launcher's adapters (`pelegate freehand`); before `adapters` for the same reason.
  "freehand-owner-adapters": [
    "pelegate/adapters/freehand-owner-instructions.ts",
    "pelegate/adapters/freehand-owner-instructions.test.ts",
    "pelegate/adapters/freehand-owner-notifier.ts",
    "pelegate/adapters/freehand-owner-notifier.test.ts",
    "pelegate/adapters/freehand-owner-server.ts",
    "pelegate/adapters/freehand-owner-server.test.ts",
    "pelegate/adapters/freehand-owner-shim.ts",
    "pelegate/adapters/freehand-owner-shim.test.ts",
    "pelegate/adapters/freehand-owner-state.ts",
    "pelegate/adapters/freehand-owner-state.test.ts",
    "pelegate/adapters/freehand-owner-view.ts",
    "pelegate/adapters/freehand-owner-view.test.ts",
    "pelegate/adapters/freehand-web-client.ts",
    "pelegate/adapters/freehand-web-client.test.ts",
  ],
  adapters: ["pelegate/adapters/"],
  // The CLI's composition root; listed before `cli` because the first match wins.
  "cli-root": ["pelegate/cli/main.ts"],
  // The delegated-child half of the CLI's composition, with fake-able dependencies (no process.env).
  "cli-child-root": ["pelegate/cli/child-main.ts", "pelegate/cli/child-main.test.ts"],
  // The FreeHand child driver's composition, with fake-able dependencies (no process.env).
  "cli-freehand-root": ["pelegate/cli/freehand-main.ts", "pelegate/cli/freehand-main.test.ts"],
  // The FreeHand owner launcher's composition, with fake-able dependencies (no process.env).
  "cli-freehand-owner-root": [
    "pelegate/cli/freehand-owner-main.ts",
    "pelegate/cli/freehand-owner-main.test.ts",
  ],
  // The Claude Code owner's composition, with fake-able dependencies (no process.env).
  "cli-owner-root": ["pelegate/cli/owner-main.ts", "pelegate/cli/owner-main.test.ts"],
  // The `tool` client over a real socket: the one test that joins the client and the server.
  "cli-tool-root": ["pelegate/cli/tool-main.test.ts"],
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
  // pi-pelegate's slash commands and status widget: pi types only, over pelegate's ports and formatting.
  commands: {
    ...presentation,
    pi: "type",
    imports: ["ports", "settings", "presentation"],
  },
  ui: { ...presentation, pi: "type", imports: ["ports", "settings", "presentation"] },
  // pelegate's host-neutral adapters (node, clock, ids, neutral definition source): no pi.
  adapters: {
    imports: ["ports", "settings", "kinds"],
    node: true,
    pi: "none",
    typebox: "any",
    env: true,
    otherPackages: false,
  },
  // CLI modules besides the root: pure parsing, formatting and orchestration over ports. They take
  // the service interfaces and the Env record by injection and never touch pi.
  cli: {
    imports: ["ports", "settings", "tool-protocol"],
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
  // The owner-tool wire protocol: constants, shapes and codecs; no I/O.
  "tool-protocol": {
    imports: [],
    node: false,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  // The owner-tool socket server and transport: node sockets, no `process.env`.
  "tool-adapters": {
    imports: ["ports", "tool-protocol"],
    node: true,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  // The `tool` client over a real socket (a test): joins the client and the server.
  "cli-tool-root": {
    imports: ["ports", "tool-protocol", "tool-adapters", "cli"],
    node: true,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  // The FreeHand driver runs processes, reports status and serves the shell's call queue (a FileQueue from the Claude adapters). Node, no pi, no env.
  "freehand-adapters": {
    imports: ["ports", "settings", "kinds", "claude-adapters"],
    node: true,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  // The FreeHand owner launcher's adapters: a web client, a notifier over the store's file queue, the
  // server process, state and the instructions file. Node, no pi, no env.
  "freehand-owner-adapters": {
    imports: ["ports", "settings", "kinds", "store", "claude-adapters"],
    node: true,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  // The CLI composition root: wires the same concrete runtime as the owner root, minus pi.
  "cli-root": {
    imports: [
      "definitions",
      "settings",
      "ports",
      "kinds",
      "backend",
      "store",
      "core",
      "services",
      "adapters",
      "tool-adapters",
      "cli",
      "cli-mcp-tools",
      "cli-child-root",
      "cli-owner-root",
      "cli-freehand-root",
      "cli-freehand-owner-root",
      "claude-adapters",
      "freehand-adapters",
      "freehand-owner-adapters",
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
  // The FreeHand driver: the same concrete child runtime as the pi child root, over FreeHand runs.
  "cli-freehand-root": {
    imports: [
      "settings",
      "ports",
      "kinds",
      "store",
      "services",
      "freehand-adapters",
      "adapters",
      "cli",
      "cli-child-root",
      "cli-mcp-tools",
    ],
    node: true,
    pi: "none",
    typebox: "none",
    env: false,
    otherPackages: false,
  },
  // The FreeHand owner launcher: the Claude owner's host (`hostOwnerSide`) over a FreeHand notifier,
  // the peer service, the owner state and the web client.
  "cli-freehand-owner-root": {
    imports: [
      "settings",
      "ports",
      "kinds",
      "store",
      "services",
      "owner-side",
      "freehand-owner-adapters",
      "claude-adapters",
      "cli",
      "cli-owner-root",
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
    imports: ["claude-adapters", "freehand-adapters", "core"],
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
