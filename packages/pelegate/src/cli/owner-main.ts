// The composition of a Claude Code owner (docs/cli.md, "Claude Code as an owner"), kept out of
// main.ts so it can be tested with fake dependencies. main.ts, the only file that reads
// `process.env`, builds the real ones and calls in here for `pelegate mcp` outside a delegated
// child. It mirrors runtime/owner-root.ts without pi: the same `OwnerSide` (runtime/owner-side.ts)
// over the same stores, with these differences:
//
// - notices go to a durable wake queue (adapters/claude-owner-notifier.ts) that `hook rewake`
//   prints, because an MCP server cannot start a turn;
// - definitions come from the neutral source (bundled, global and, only when the caller says the
//   project is trusted, the project's `.pi/pelegate/agents`); skills are not resolved;
// - no model is inherited by children, no status widget, no double-load guard;
// - the peer inbox is watched by `hook rewake`, not here, so the peer service's start and stop are
//   no-ops in this process (list_peers and message_peer still work).
// The MCP server lives as long as the Claude session: the caller closes it on stdin end or SIGTERM.

import {
  ClaudeOwnerNotifier,
  openOwnerWakeQueue,
  ownerWakeKey,
  type OwnerWakeRecord,
} from "../adapters/claude-owner-notifier.ts";
import type { FileQueue } from "../adapters/claude-queue.ts";
import { createProcessSignaler } from "../adapters/process-signal.ts";
import { createNeutralDefinitionSource } from "../adapters/neutral-definition-source.ts";
import { createDefinitionCatalog } from "../definitions/catalog.ts";
import type { HcBackend } from "../ports/hc.ts";
import type { Clock, IdGen, Logger, Notifier, SelfIdentity } from "../ports/runtime.ts";
import type { PeerService } from "../ports/services.ts";
import type { Settings } from "../settings/schema.ts";
import {
  OwnerSide,
  boundedWait,
  buildStores,
  errorText,
  requiredToolsFor,
  runSteps,
  type OwnerSideDeps,
  type Stores,
} from "../runtime/owner-side.ts";
import type { McpTool } from "./mcp.ts";
import { mcpTools } from "./mcp-tools.ts";

/** pi's per-project config directory name; project definitions live in `<cwd>/.pi/pelegate/agents`. */
const PROJECT_CONFIG_DIR = ".pi";

export interface OwnerMcpDeps extends OwnerSideDeps {
  agentDir: string;
  cwd: string;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  pelegateVersion: string;
  settings: Settings;
  /** The owner's identity: role owner, the Claude session id as session and scope, depth 0. */
  identity: SelfIdentity;
  hc: HcBackend;
  /** The hc endpoint (socket path) the hook resolves too; part of the wake queue key. */
  hcEndpoint?: string;
  /** The CLI's peer service, for list_peers and message_peer. */
  peers: PeerService;
  /** Directory of the bundled agent definitions (`src/definitions/agents`). */
  bundledAgentsDir: string;
  /** Whether project-local definitions may be loaded (PELEGATE_CLI_PROJECT_TRUSTED=1). */
  projectTrusted: boolean;
  /** stderr, for alerts. */
  alert(text: string, level: "info" | "warning" | "error"): void;
}

export interface OwnerMcp {
  tools: McpTool[];
  side: OwnerSide;
  wake: FileQueue<OwnerWakeRecord>;
  /** Resolves when the background start has finished; a failure is alerted, never thrown. */
  started: Promise<void>;
  /** Stops the services in owner-root's order. Idempotent. The caller closes hc afterwards. */
  close(): Promise<void>;
}

/** What `hostOwnerSide` needs: the Claude owner's deps minus what the caller supplies itself. */
export interface OwnerHostDeps extends OwnerSideDeps {
  agentDir: string;
  cwd: string;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  pelegateVersion: string;
  settings: Settings;
  identity: SelfIdentity;
  hc: HcBackend;
  bundledAgentsDir: string;
  projectTrusted: boolean;
  alert(text: string, level: "info" | "warning" | "error"): void;
  stores: Stores;
  /** Where owner notices go (the Claude wake queue, or a FreeHand session). */
  notifier: Notifier;
  /** The peer service the owner tools list and message through; its start and stop run with the services. */
  peerService: PeerService;
  /** What to do when the background start fails, appended to the alert (the host's restart step). */
  startFailedAction: string;
}

export interface OwnerHost {
  tools: McpTool[];
  side: OwnerSide;
  /** Starts the background services once; later calls return the same promise. A failure is alerted, never thrown. */
  start(): Promise<void>;
  /** Stops the services in owner-root's order. Idempotent. The caller closes hc afterwards. */
  close(): Promise<void>;
}

/**
 * The owner services and tools over the given stores, notifier and peer service, shared by the
 * Claude owner (`openOwnerMcp`) and the FreeHand launcher. Nothing runs until `start`.
 */
export function hostOwnerSide(deps: OwnerHostDeps): OwnerHost {
  const { logger, settings, identity } = deps;
  const source = createNeutralDefinitionSource({
    bundledRoot: deps.bundledAgentsDir,
    agentDir: deps.agentDir,
    configDirName: PROJECT_CONFIG_DIR,
    // Only this session's project is vouched for, and only when the caller said so.
    isProjectTrusted: (cwd) => cwd === deps.cwd && deps.projectTrusted,
    onWarning: (m) => logger.warn(m),
  });
  // TODO(#77): P3. Project definitions load only when PELEGATE_CLI_PROJECT_TRUSTED=1.
  // Current behavior: otherwise none are loaded (the CLI has no trust prompt). Act when users want
  // project definitions from a Claude owner without the env; candidate: read pi's trust store.
  const catalog = createDefinitionCatalog({
    source,
    parseFrontmatter: source.parseFrontmatter,
    getSettings: () => settings,
    extraGlobalRoots: () => source.legacyGlobalRoots(),
    requiredTools: (d) => requiredToolsFor(settings, d),
  });
  const side = new OwnerSide({
    common: {
      clock: deps.clock,
      ids: deps.ids,
      logger,
      trace: { emit() {} },
      settings,
      identity,
      pelegateVersion: deps.pelegateVersion,
    },
    hc: deps.hc,
    stores: deps.stores,
    notifier: deps.notifier,
    catalog,
    deps,
    signalProcess: createProcessSignaler(),
    // A Claude owner passes no model: a child takes the definition's, or a permitted override.
    // TODO(#79): no status widget, owner model or owner usage exists in Claude
    // Code. Current behavior: agent status is read with list_agents and inspect_agent only.
    ownerModel: () => undefined,
    retention: true,
    peerService: deps.peerService,
  });
  const tools = mcpTools({
    settings,
    identity,
    clock: deps.clock,
    insideHc: identity.terminalId !== undefined,
    log: (m) => logger.warn(m),
    owner: side.services,
  });
  const abort = new AbortController();
  let started: Promise<void> | undefined;
  const start = (): Promise<void> =>
    (started ??= side.start(abort.signal).catch((error: unknown) => {
      if (!abort.signal.aborted)
        deps.alert(
          `pelegate could not start its background services: ${errorText(error)}. ${deps.startFailedAction}`,
          "error",
        );
    }));
  let closing: Promise<void> | undefined;
  return {
    tools,
    side,
    start,
    close() {
      closing ??= (async () => {
        await runSteps(logger, [
          ["abort the background start", () => abort.abort()],
          [
            "wait for the background start",
            () => (started ? boundedWait(started, deps.clock, settings, logger) : undefined),
          ],
          ["stop the services", () => side.stopServices()],
          ["stop the notice coalescer", () => side.coalescer.stop()],
        ]);
      })();
      return closing;
    },
  };
}

export function openOwnerMcp(deps: OwnerMcpDeps): OwnerMcp {
  const { logger, settings, identity } = deps;
  const stores = buildStores({
    dataRoot: identity.dataRoot,
    agentDir: deps.agentDir,
    scopeId: identity.scopeId,
    settings: () => settings,
    clock: deps.clock,
    ids: deps.ids,
    logger,
  });
  // This server keeps the session id it was spawned with while `hook rewake` gets a new one after
  // /clear, so the queue is keyed by the hc terminal both share (ownerWakeKey); outside hc it falls
  // back to the session id and a /clear strands notices (docs/cli.md).
  const wake = openOwnerWakeQueue(
    stores.dataRoot,
    ownerWakeKey({
      ...identity,
      ...(deps.hcEndpoint !== undefined ? { hcEndpoint: deps.hcEndpoint } : {}),
    }),
    (m) => logger.warn(m),
  );
  const notifier = new ClaudeOwnerNotifier({
    queue: wake,
    now: () => deps.clock.now(),
    alert: deps.alert,
  });
  const host = hostOwnerSide({
    ...deps,
    stores,
    notifier,
    startFailedAction:
      "Check that herdr-core is running (`hc server status`), then restart the pelegate MCP server (/mcp in Claude Code).",
    // The peer inbox is watched by `hook rewake`, not here, so the peer service's start and stop
    // are no-ops in this process (list_peers and message_peer still work).
    peerService: {
      start: async () => undefined,
      stop: async () => undefined,
      list: (signal) => deps.peers.list(signal),
      message: (input, signal) => deps.peers.message(input, signal),
    },
  });
  return {
    tools: host.tools,
    side: host.side,
    wake,
    started: host.start(),
    close: () => host.close(),
  };
}
