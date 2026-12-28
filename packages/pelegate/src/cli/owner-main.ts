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
// - no model is inherited by children, no double-load guard; in place of the status widget, the
//   children's states go to a file that `pelegate status-line` reads (adapters/claude-owner-view.ts);
// - the peer inbox is watched by `hook rewake`, not here, so the peer service's start and stop are
//   no-ops in this process (list_peers and message_peer still work).
// The MCP server lives as long as the Claude session: the caller closes it on stdin end or SIGTERM.

import { hostname } from "node:os";
import {
  ClaudeOwnerNotifier,
  holdsWholeText,
  openOwnerWakeQueue,
  ownerWakeKey,
  type OwnerWakeRecord,
} from "../adapters/claude-owner-notifier.ts";
import { ownerViewPath, publishOwnerView } from "../adapters/claude-owner-view.ts";
import type { FileQueue } from "../adapters/claude-queue.ts";
import { createProcessSignaler } from "../adapters/process-signal.ts";
import { projectTrust, untrustedProjectNotice } from "../adapters/project-trust.ts";
import { createNeutralDefinitionSource } from "../adapters/neutral-definition-source.ts";
import { createDefinitionCatalog } from "../definitions/catalog.ts";
import { refuseProjectDefinitions } from "../definitions/project-refusals.ts";
import type { DefinitionCatalog } from "../ports/definitions.ts";
import type { HcBackend } from "../ports/hc.ts";
import type { Clock, IdGen, Logger, SelfIdentity } from "../ports/runtime.ts";
import type { PeerService } from "../ports/services.ts";
import type { TraceSink } from "../ports/trace.ts";
import type { Settings } from "../settings/schema.ts";
import type { ProcessJournal } from "../store/journal-notifier.ts";
import {
  OwnerSide,
  boundedWait,
  buildStores,
  errorText,
  hasOpenDelegations,
  ownerToolsAllowed,
  requiredToolsFor,
  runningDelegations,
  runSteps,
  withOwnerLimits,
  type OwnerSideDeps,
} from "../runtime/owner-side.ts";
import { PROJECT_TRUSTED_ENV } from "../services/launch.ts";
import { listOwnedAgents } from "../services/shared/owned-agents.ts";
import { NO_TRACE } from "../services/shared/trace.ts";
import type { McpTool } from "./mcp.ts";
import { mcpTools, type OpenChildOwner } from "./mcp-tools.ts";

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
  /** The process's change journal (cli/session-main.ts builds and closes it); its notifier is the store's sink. */
  journal: ProcessJournal;
  /** The owner's identity: role owner, the Claude session id as session and scope, depth 0. */
  identity: SelfIdentity;
  hc: HcBackend;
  /** The process's recorder, which the hc client has too. Absent: nothing is recorded. */
  trace?: TraceSink;
  /** The hc endpoint (socket path) the hook resolves too; part of the wake queue key. */
  hcEndpoint?: string;
  /** The CLI's peer service, for list_peers and message_peer. */
  peers: PeerService;
  /** Directory of the bundled agent definitions (`src/definitions/agents`). */
  bundledAgentsDir: string;
  /** Whether the user trusted this project in pi, so that its settings and definitions load. */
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

/** The definitions a process without pi loads: bundled, global and, when vouched for, the project's. */
function neutralCatalog(
  deps: Pick<OwnerMcpDeps, "bundledAgentsDir" | "agentDir" | "cwd" | "projectTrusted" | "logger">,
  settings: Settings,
  notice?: string,
): DefinitionCatalog {
  const source = createNeutralDefinitionSource({
    bundledRoot: deps.bundledAgentsDir,
    agentDir: deps.agentDir,
    configDirName: PROJECT_CONFIG_DIR,
    // Only this session's project is vouched for, and only when the caller said so.
    isProjectTrusted: (cwd) => cwd === deps.cwd && deps.projectTrusted,
    onWarning: (m) => deps.logger.warn(m),
  });
  // TODO(#77): P3. A Claude owner has no trust prompt of its own. Current behavior: project
  // definitions load only for a folder trusted in pi. Act when users want to allow them without pi.
  return createDefinitionCatalog({
    source,
    parseFrontmatter: source.parseFrontmatter,
    getSettings: () => settings,
    extraGlobalRoots: () => source.legacyGlobalRoots(),
    requiredTools: (d) => requiredToolsFor(settings, d),
    notices: (cwd) => (notice !== undefined && cwd === deps.cwd ? [notice] : []),
  });
}

/**
 * The catalog of a delegated Claude Code child: the neutral one, which in an unvouched project also
 * refuses every name the project's own definition files speak for, where `refusesIn` the folder.
 */
function childCatalog(
  deps: ChildOwnerDeps & { logger: Logger },
  settings: Settings,
  allowed: readonly string[],
  refusesIn: (cwd: string) => boolean,
): DefinitionCatalog {
  const catalog = neutralCatalog(deps, settings);
  if (deps.projectTrusted) return catalog;
  const trusted = createNeutralDefinitionSource({
    bundledRoot: deps.bundledAgentsDir,
    agentDir: deps.agentDir,
    configDirName: PROJECT_CONFIG_DIR,
    isProjectTrusted: () => true,
  });
  return refuseProjectDefinitions(catalog, {
    projectRoot: (cwd) => trusted.roots(cwd).project!,
    parseFrontmatter: trusted.parseFrontmatter,
    maxFileBytes: () => settings.delegation.definitionFileMaxBytes,
    allowed,
    applies: refusesIn,
  });
}

export interface ChildOwnerDeps extends OwnerSideDeps {
  agentDir: string;
  cwd: string;
  /** Directory of the bundled agent definitions (`src/definitions/agents`). */
  bundledAgentsDir: string;
  projectTrusted: boolean;
  hc: HcBackend;
  /** The process's recorder, which the hc client has too. Absent: nothing is recorded. */
  trace?: TraceSink;
  /** The process's change journal; read when the owner side is built. */
  journal(): ProcessJournal;
}

/**
 * The owner side of a delegated Claude Code child (child-mcp.ts takes this as `owner`): the same
 * `OwnerSide` as a pi child's, with no retention, no peers and no model to inherit.
 */
export function childOwner(deps: ChildOwnerDeps): OpenChildOwner {
  return (input) => {
    const { settings, logger, clock } = input;
    const gate = ownerToolsAllowed(input.bootstrap, settings);
    if (!gate.allowed) return gate.problem === undefined ? {} : { problem: gate.problem };
    const { allowedDefinitions } = input.bootstrap!;
    const identity = withOwnerLimits(input.identity, input.bootstrap!);
    const stores = buildStores({
      dataRoot: identity.dataRoot,
      agentDir: deps.agentDir,
      scopeId: identity.scopeId,
      settings: () => settings,
      clock,
      ids: input.ids,
      logger,
      journal: deps.journal(),
    });
    // What its own owner said of this folder, from its command line only (core/claude-launch.ts).
    const said = deps.env[PROJECT_TRUSTED_ENV];
    const trustsProject = projectTrust({
      agentDir: deps.agentDir,
      cwd: deps.cwd,
      own: () => said === "1",
      refuses: () => said !== "1",
    });
    const side = new OwnerSide({
      common: {
        clock,
        ids: input.ids,
        logger,
        trace: deps.trace ?? NO_TRACE,
        settings,
        identity,
        pelegateVersion: input.pelegateVersion,
      },
      hc: deps.hc,
      stores,
      notifier: input.notifier(),
      // An untrusted project restricts nothing. A child started by 0.5.0 was told nothing about
      // its folder, so there the refusals stay.
      catalog: childCatalog(
        { ...deps, logger },
        settings,
        allowedDefinitions,
        (cwd) => said === undefined || trustsProject(cwd),
      ),
      deps,
      signalProcess: createProcessSignaler(),
      trustsProject,
      // TODO(#79): a Claude child's model is not known, so its own children inherit none.
      ownerModel: () => undefined,
      retention: false,
      ownAuthority: input.ownAuthority,
    });
    // Read once, when the tool list is fixed: a definition can lose its agents between resumes,
    // and the agents it started before must stay reachable.
    let owns = false;
    try {
      owns = listOwnedAgents(stores.store, identity).entries.length > 0;
    } catch (error) {
      logger.warn(
        `pelegate could not list this agent's own agents: ${JSON.stringify(errorText(error))}. Action: check that the mailbox directory is readable; ask the owner to stop this agent and start it again if list_agents is missing.`,
      );
    }
    return {
      owner: {
        offersTools: input.bootstrap!.allowedDefinitions.length > 0 || owns,
        services: side.services,
        start: async (signal) => {
          try {
            await side.start(signal);
          } catch (error) {
            // What did start would go on delivering reports to a child told they cannot reach it.
            await side.stopServices();
            throw error;
          }
        },
        close: (started, stopRuntime) =>
          runSteps(logger, [
            [
              "wait for the background start",
              () =>
                boundedWait(
                  started.then(() => undefined),
                  clock,
                  settings,
                  logger,
                ),
            ],
            ["stop the owner services", () => side.stopServices()],
            ["stop the child runtime", stopRuntime],
            ["stop the notice coalescer", () => side.coalescer.stop()],
          ]),
        holdsResult: () => side.coalescer.pending() > 0 || hasOpenDelegations(stores, identity),
        runningAgents: () => runningDelegations(stores, identity),
        revokeBelow: (tool) => side.messaging.revokeBelow(tool),
      },
    };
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
    journal: deps.journal,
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
  const notice = untrustedProjectNotice(deps.cwd, deps.projectTrusted);
  if (notice !== undefined) deps.alert(notice, "warning");
  const catalog = neutralCatalog(deps, settings, notice);
  const side = new OwnerSide({
    common: {
      clock: deps.clock,
      ids: deps.ids,
      logger,
      trace: deps.trace ?? NO_TRACE,
      settings,
      identity,
      pelegateVersion: deps.pelegateVersion,
    },
    hc: deps.hc,
    stores,
    notifier,
    catalog,
    deps,
    signalProcess: createProcessSignaler(),
    // For pi children. A Claude Code session cannot refuse a project; pi's record does.
    trustsProject: projectTrust({
      agentDir: deps.agentDir,
      cwd: deps.cwd,
      own: () => deps.projectTrusted,
      refuses: () => false,
    }),
    // A Claude owner passes no model: a child takes the definition's, or a permitted override.
    // TODO(#79): no owner model or owner usage exists in Claude Code, and no panel with a row per
    // agent. Current behavior: `pelegate status-line` shows label, state and age on one line.
    ownerModel: () => undefined,
    retention: true,
    holdsWholeText: (id) => holdsWholeText(wake.directory, id),
    peerService: {
      start: async () => undefined,
      stop: async () => undefined,
      list: (signal) => deps.peers.list(signal),
      message: (input, signal) => deps.peers.message(input, signal),
    },
  });
  const tools = mcpTools({
    settings,
    identity,
    clock: deps.clock,
    insideHc: identity.terminalId !== undefined,
    log: (m) => logger.warn(m),
    owner: side.services,
  });
  // Before the start, whose first read of the mailboxes is the first thing to show.
  const view = publishOwnerView({
    path: ownerViewPath({
      dataRoot: stores.dataRoot,
      host: hostname(),
      env: deps.env,
      sessionId: identity.sessionId,
    }),
    status: side.status,
    settings,
    clock: deps.clock,
    logger,
  });
  const abort = new AbortController();
  const started = side.start(abort.signal).catch((error: unknown) => {
    if (!abort.signal.aborted)
      deps.alert(
        `pelegate could not start its background services: ${errorText(error)}. Check that herdr-core is running (\`hc server status\`), then restart the pelegate MCP server (/mcp in Claude Code).`,
        "error",
      );
  });
  let closing: Promise<void> | undefined;
  return {
    tools,
    side,
    wake,
    started,
    close() {
      closing ??= (async () => {
        await runSteps(logger, [
          ["abort the background start", () => abort.abort()],
          [
            "wait for the background start",
            () => boundedWait(started, deps.clock, settings, logger),
          ],
          ["remove the status line's file", () => view.close()],
          ["stop the services", () => side.stopServices()],
          ["stop the notice coalescer", () => side.coalescer.stop()],
        ]);
      })();
      return closing;
    },
  };
}
