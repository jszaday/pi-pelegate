// The commands that need pelegate's runtime, in one place: `main.ts` (the only file that reads
// `process.env`) parses the command, resolves the session and imports this module when the command is
// not one it answers itself. It builds the concrete runtime (settings, hc client, file mailbox
// store, peer service) and hands it to `runCommand`; the runtime is the same one the extension uses,
// with a stdout Notifier in place of pi's.
// `mcp` runs the delegated child's server (child-mcp.ts) when the PELEGATE_* child contract is in the
// environment, else the Claude Code owner's (owner-main.ts); `hook rewake` also waits on the owner
// wake queue; see docs/cli.md. Each server's modules are imported only by `mcp` (#149).
// TODO(#149): an owner's `hook rewake` stays resident for up to an hour and still loads typebox here,
// through the settings and the record schemas; current behavior: about 25 MB more than a child's watch.

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { createHcClient } from "../backend/hc-client.ts";
import { resolveHcEndpoint } from "../backend/hc-endpoint.ts";
import {
  keepWholeText,
  openOwnerWakeQueue,
  OwnerSession,
  ownerWakeKey,
} from "../adapters/claude-owner-notifier.ts";
import { createNodeLaunchHost, nodeEndpointFs, nodeIds } from "../adapters/host.ts";
import { parseChildIdentity } from "../adapters/env-reader.ts";
import { resolveHostIdentity } from "../adapters/host-identity.ts";
import { BUNDLED_AGENTS_DIR } from "../definitions/bundled.ts";
import { KINDS } from "../kinds/registry.ts";
import type { HcBackend } from "../ports/hc.ts";
import type { Clock, Env, LogFields, Logger } from "../ports/runtime.ts";
import { fileReaders, loadSettings, piSettingsPaths } from "../settings/sources.ts";
import type { Settings } from "../settings/schema.ts";
import { savedProjectTrust } from "../adapters/project-trust.ts";
import { PeerServiceImpl } from "../services/peers.ts";
import { NO_TRACE } from "../services/shared/trace.ts";
import { FileEvidenceStore } from "../store/evidence.ts";
import { createProcessJournal } from "../store/journal-notifier.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { FilePeerInboxCollector } from "../store/peer-gc.ts";
import type { TraceRecorder } from "../store/trace-recorder.ts";
import type { OutputMode, RuntimeCommand } from "./args.ts";
import type { ChildContext } from "./child-main.ts";
import type { ChildMcp } from "./child-mcp.ts";
import { resolveName, type CliSession } from "./config.ts";
import { keepPeerLabels, TURN_HOOKS_ENV } from "./hook.ts";
import { FirstNoticeNotifier, withoutRefusalAlerts, withoutRefusalLogs } from "./notifier.ts";
import { EXIT_USAGE, HandoffNotifier, runCommand, type RunDeps } from "./run.ts";
import type { RewakeIo } from "./hook.ts";

/** What `main.ts` resolved before it imported this module. */
export interface SessionInput {
  command: RuntimeCommand;
  output: OutputMode;
  env: Env;
  /** The PELEGATE_* child contract is in the environment. */
  childMode: boolean;
  session: CliSession;
  clock: Clock;
  cwd: string;
  agentDir: string;
  dataRoot: string;
  /** pelegate's package version. */
  version: string;
  /** Absolute path of the CLI entry, which a Claude child's hooks and MCP server run. */
  mainPath: string;
  /** The single-instance guard of a rewake watch, keyed on the session id by default. */
  claimRewakeGuard(key?: string): (() => void) | undefined;
  /** Where stderr text goes. */
  err(text: string): void;
  /** Where `hook rewake` writes the delivered text. */
  deliver: RewakeIo["deliver"];
  /** SessionStart's `source`, from the hook payload. */
  hookSource?: string;
}

/**
 * The pi extension entry, when `@jszaday/pi-pelegate` is installed where this package can resolve
 * it (a workspace checkout, or a sibling install); a pi child of a Claude owner is launched with
 * `--extension` pointing at it. Absent otherwise: the child then relies on pi's own configuration.
 */
// TODO(#83): P3. Without a sibling install the flag is omitted and pi must load the extension itself.
function piExtensionPath(): string | undefined {
  try {
    return createRequire(import.meta.url).resolve("@jszaday/pi-pelegate/src/index.ts");
  } catch {
    return undefined;
  }
}

/**
 * This process's change-journal notifier (#254): one per process, shared by every store it builds.
 * The host identity is resolved lazily, on the first announced write, so a process that never
 * writes touches no state file.
 */
function journalNotifier(o: {
  env: Env;
  dataRoot: string;
  settings: () => Settings;
  clock: Clock;
  logger: Logger;
  version: string;
  sessionId?: string;
}) {
  return createProcessJournal({
    dataRoot: o.dataRoot,
    settings: o.settings,
    clock: o.clock,
    logger: o.logger,
    host: () => {
      const name = hostname();
      const host = resolveHostIdentity(o.env, name, homedir());
      return host.ok ? { ok: true, hostId: host.hostId, hostname: name } : host;
    },
    runId: randomUUID,
    pid: process.pid,
    version: o.version,
    ...(o.sessionId === undefined ? {} : { sessionId: o.sessionId }),
  });
}

/**
 * This process's recorder (docs/design-trace.md), or undefined when it does not record. Hooks and
 * `whoami` never do. Under the child contract the owner's settings decide, whatever this user's say.
 * The module is loaded only when it may be needed, so that a resident `hook rewake` does not pay for it.
 */
async function openSessionTrace(
  input: SessionInput,
  settings: Settings,
  logger: Logger,
  terminalId: string | undefined,
): Promise<TraceRecorder | undefined> {
  const { command, env, childMode, clock, cwd, agentDir, dataRoot } = input;
  if (command.name === "hook" || command.name === "whoami") return undefined;
  if (!childMode && !settings.trace.enabled) return undefined;
  const { openTrace, ownerTraceSettings } = await import("../store/trace-root.ts");
  let recordBy: Settings | undefined = settings;
  let agent: { run: string; depth: number } | undefined;
  if (childMode) {
    const { sessionId } = input.session;
    const parsed = parseChildIdentity(env, { sessionId, cwd, agentDir, dataRoot });
    if (!parsed.ok) return undefined; // the command itself reports a broken contract
    const { depth, child } = parsed.value;
    agent = { run: child.runId, depth };
    const { mailbox, runId } = child;
    recordBy = ownerTraceSettings({ dataRoot, mailbox, runId, settings, clock });
  }
  if (recordBy === undefined) return undefined;
  const from = recordBy;
  const server = command.name === "mcp";
  return openTrace({
    dataRoot,
    settings: () => from,
    clock,
    role: !server ? "command" : agent ? "child" : "owner",
    ...(server && agent ? { ...agent, terminal: terminalId } : {}),
    // An agent reads the error output of a command that it runs.
    ...(server ? { logger } : {}),
    hostId: () => {
      const host = resolveHostIdentity(env, hostname(), homedir());
      return host.ok ? host.hostId : undefined;
    },
  });
}

/** Runs one command over the concrete runtime and returns its exit code. */
export async function runSession(input: SessionInput): Promise<number> {
  const { command, output, env, childMode, clock, cwd, agentDir, dataRoot } = input;
  const { version, mainPath, claimRewakeGuard, err, deliver } = input;
  const ownerMcp = command.name === "mcp" && !childMode;
  // Project settings and definitions apply to a Claude owner only when the user trusted the folder
  // in pi (the CLI has no trust prompt). No variable counts: a project's Claude Code settings can
  // set any.
  const projectTrusted = ownerMcp && savedProjectTrust(agentDir, cwd);
  const debug = env.PELEGATE_CLI_DEBUG !== undefined && env.PELEGATE_CLI_DEBUG !== "";
  const line = (level: string, message: string, fields?: LogFields) =>
    err(`${level}: ${message}${fields ? ` ${JSON.stringify(fields)}` : ""}`);
  const hook = command.name === "hook";
  const baseLogger: Logger = {
    debug: (m, f) => debug && line("debug", m, f),
    info: (m, f) => debug && line("info", m, f),
    warn: (m, f) => line("warn", m, f),
    error: (m, f) => line("error", m, f),
  };
  // In hook mode stderr is the wake text, so the second-message refusal must not reach it.
  const logger = hook ? withoutRefusalLogs(baseLogger) : baseLogger;
  if (ownerMcp && !projectTrusted && env.PELEGATE_CLI_PROJECT_TRUSTED !== undefined)
    logger.warn(
      `PELEGATE_CLI_PROJECT_TRUSTED is no longer read, because a project's own settings can set it. Action: run \`pi\` in ${cwd}, enter /trust, choose Trust, then restart this session.`,
    );
  // Settings come from pi's files so the CLI honours the same `pelegate` keys; the project layer
  // is applied only for a Claude owner in a folder trusted in pi.
  const { settings, issues } = loadSettings(
    fileReaders({ ...piSettingsPaths(agentDir, cwd), isProjectTrusted: () => projectTrusted }),
  );
  for (const issue of issues)
    if (issue.layer !== "project" || projectTrusted)
      logger.warn(`settings ${issue.key} (${issue.layer}): ${issue.message}`);

  const endpoint = resolveHcEndpoint(
    {
      env,
      socketPathSetting: settings.hc.socketPath,
      uid: process.getuid?.() ?? 0,
      platform: process.platform,
    },
    nodeEndpointFs,
  );
  // Before the client, so that its first call is recorded. A process that exits at once, as a child's
  // server does on SIGTERM, closes it through the recorder's own exit handler.
  const trace = await openSessionTrace(input, settings, logger, endpoint.callerTerminalId);
  const traceSink = trace ? { trace } : {};
  const hc = createHcClient({
    endpoint,
    env,
    clock,
    settings: settings.hc,
    logger,
    ...traceSink,
  });
  const name = resolveName(env, input.session.host, endpoint.callerTerminalId);
  const { sessionId } = input.session;
  if (childMode && command.name === "mcp") {
    try {
      return await serveChildMcp({
        mainPath,
        ctx: {
          env,
          agentDir,
          dataRoot,
          cwd,
          clock,
          sessionId: env.CLAUDE_CODE_SESSION_ID ?? sessionId,
          ...(endpoint.callerTerminalId !== undefined
            ? { terminalId: endpoint.callerTerminalId }
            : {}),
        },
        hc,
        ...traceSink,
        logger,
        settings,
        version,
      });
    } finally {
      await hc.close();
      trace?.close();
    }
  }
  const journal = journalNotifier({
    env,
    dataRoot,
    settings: () => settings,
    clock,
    logger,
    version,
    sessionId,
  });
  const store = new FileMailboxStore({
    mailboxRoot: join(dataRoot, "mailboxes"),
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
    scopeIndexPath: join(dataRoot, "mailbox-scope-index.json"),
    kinds: KINDS,
    settings: () => settings,
    clock,
    logger,
    notices: journal.notices,
  });
  const printAlert = (text: string, level: string) => err(`[${level}] ${text}`);
  const notifier = new FirstNoticeNotifier(hook ? withoutRefusalAlerts(printAlert) : printAlert);
  const identity = {
    role: "owner" as const,
    sessionId,
    cwd,
    agentDir,
    dataRoot,
    scopeId: sessionId,
    depth: 0,
    ...(endpoint.callerTerminalId !== undefined ? { terminalId: endpoint.callerTerminalId } : {}),
  };
  // The wake queue is shared by every session in this terminal (/clear changes the session id only).
  const wakeKey = ownerWakeKey({ ...identity, hcEndpoint: endpoint.socketPath });
  const claimWakeGuard = () => claimRewakeGuard(`wake:${wakeKey}`);
  // Only a non-child `hook rewake` reads the owner wake queue and takes peer messages over.
  const handoff =
    command.name === "hook" && command.action === "rewake"
      ? new HandoffNotifier(withoutRefusalAlerts(printAlert))
      : undefined;
  // TODO(#62): the peer service's error actions are written for pi users
  // ("run /reload", "start pi inside an hc terminal"); the CLI prints them unchanged.
  const peers = new PeerServiceImpl({
    clock,
    ids: nodeIds,
    logger,
    trace: trace ?? NO_TRACE,
    settings,
    identity,
    pelegateVersion: version,
    hc: hook ? keepPeerLabels(hc) : hc,
    store,
    notifier: handoff ?? notifier,
    collector: new FilePeerInboxCollector({
      peersRoot: join(dataRoot, "peers"),
      dataRoot,
      store,
      settings: () => settings,
    }),
    sessionName: () => name,
  });
  // A failure to open the queues (a link under the data root) is reported by rewakeExit as one
  // stderr line.
  const ownerDelivery = (notifier: HandoffNotifier): NonNullable<RunDeps["owner"]> => {
    const wake = openOwnerWakeQueue(dataRoot, wakeKey, (m) => logger.warn(m));
    const evidence = new FileEvidenceStore({
      root: join(dataRoot, "evidence"),
      settings: () => settings,
      clock,
      ids: nodeIds,
      logger,
    });
    return {
      session: new OwnerSession(dataRoot, sessionId, (m) => logger.warn(m)),
      wake,
      keep: keepWholeText(evidence, wake.directory, {
        now: () => clock.now(),
        retentionMs: settings.mailbox.retentionMs,
      }),
      notifier,
      markPeer: (id) => store.markProcessed(store.peerInbox(sessionId), "peer", id),
      inTerminal: endpoint.callerTerminalId !== undefined,
      backstopMs: settings.mailbox.watchFallbackPollMaxMs,
      ...(env[TURN_HOOKS_ENV] === "1" ? { turnHooks: true } : {}),
      ...(input.hookSource === undefined ? {} : { source: input.hookSource }),
    };
  };
  try {
    return await runCommand(command, output, {
      peers,
      notifier,
      clock,
      who: {
        peerId: sessionId,
        name,
        ...(endpoint.callerTerminalId !== undefined
          ? { terminalId: endpoint.callerTerminalId }
          : {}),
        cwd,
        agentDir,
        socketPath: endpoint.socketPath,
      },
      out: (text) => console.log(text),
      err,
      deliver,
      claimRewakeGuard,
      claimWakeGuard,
      ...(handoff ? { owner: ownerDelivery(handoff) } : {}),
      serveMcp: async () => {
        const [{ createMcpServer, serveLines }, { mcpTools }, { openOwnerMcp }] = await Promise.all(
          [import("./mcp.ts"), import("./mcp-tools.ts"), import("./owner-main.ts")],
        );
        const piExtension = piExtensionPath();
        const owner = ownerMcp
          ? openOwnerMcp({
              env,
              ...(piExtension === undefined ? {} : { extensionPath: piExtension }),
              claudeMainPath: mainPath,
              bundledAgentsDir: BUNDLED_AGENTS_DIR,
              host: createNodeLaunchHost(env),
              agentDir,
              cwd,
              clock,
              ids: nodeIds,
              logger,
              pelegateVersion: version,
              settings,
              identity,
              hc,
              ...traceSink,
              hcEndpoint: endpoint.socketPath,
              peers,
              projectTrusted,
              alert: printAlert,
              journal,
            })
          : undefined;
        const server = createMcpServer({
          tools:
            owner?.tools ??
            mcpTools({
              settings,
              identity,
              peers,
              clock,
              insideHc: endpoint.callerTerminalId !== undefined,
              log: (m) => logger.warn(m),
            }),
          info: { name: "pelegate", version },
          log: (m) => logger.warn(m),
        });
        const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
        // The Claude session ends the server by closing stdin or by SIGTERM; both close the input,
        // which ends the serve loop and lets the owner services stop in order below.
        const onSignal = () => input.close();
        process.once("SIGTERM", onSignal);
        process.once("SIGINT", onSignal);
        try {
          await serveLines(
            server,
            input,
            (frame) => process.stdout.write(`${frame}\n`),
            (m) => logger.warn(m),
          );
        } finally {
          process.off("SIGTERM", onSignal);
          process.off("SIGINT", onSignal);
          await owner?.close();
        }
      },
    });
  } finally {
    journal.close();
    await hc.close();
    trace?.close();
  }
}

/** `mcp` in a delegated child (the PELEGATE_* contract is in the environment). */
async function serveChildMcp(deps: {
  ctx: ChildContext;
  mainPath: string;
  hc: HcBackend;
  trace?: TraceRecorder;
  logger: Logger;
  settings: Settings;
  version: string;
}): Promise<number> {
  const { ctx, logger, version } = deps;
  const traceSink = deps.trace ? { trace: deps.trace } : {};
  const [{ openChildMcp, watchChildShutdown }, { createMcpServer, serveLines }] = await Promise.all(
    [import("./child-mcp.ts"), import("./mcp.ts")],
  );
  // One journal for the child's own writes and its owner side (#254).
  let journal: ReturnType<typeof journalNotifier> | undefined;
  const journalOver = (settings: () => Settings) =>
    (journal ??= journalNotifier({
      env: ctx.env,
      dataRoot: ctx.dataRoot,
      settings,
      clock: ctx.clock,
      logger,
      version,
      sessionId: ctx.sessionId,
    }));
  // Without a bootstrap record the child may not delegate, so the owner side is not even loaded.
  const delegates = existsSync(join(ctx.env.PELEGATE_MAILBOX ?? "", "bootstrap.json"));
  const ownerMain = delegates ? await import("./owner-main.ts") : undefined;
  const piExtension = piExtensionPath();
  let child: ChildMcp;
  try {
    child = openChildMcp({
      ctx,
      ids: nodeIds,
      logger,
      pelegateVersion: version,
      settings: deps.settings,
      hc: deps.hc,
      ...traceSink,
      realCwd: () => nodeEndpointFs.realpath(ctx.cwd),
      notices: (settings) => journalOver(settings).notices,
      ...(ownerMain
        ? {
            owner: ownerMain.childOwner({
              env: ctx.env,
              ...(piExtension === undefined ? {} : { extensionPath: piExtension }),
              claudeMainPath: deps.mainPath,
              bundledAgentsDir: BUNDLED_AGENTS_DIR,
              host: createNodeLaunchHost(ctx.env),
              agentDir: ctx.agentDir,
              cwd: ctx.cwd,
              // TODO(#77): a child loads no project definitions.
              projectTrusted: false,
              hc: deps.hc,
              ...traceSink,
              journal: () => journalOver(() => deps.settings),
            }),
          }
        : {}),
    });
  } catch (error) {
    console.error(`pelegate mcp: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_USAGE;
  }
  const server = createMcpServer({
    tools: child.tools,
    info: { name: "pelegate", version },
    log: (m) => logger.warn(m),
    onToolsListed: () => child.markToolsListed(),
  });
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  watchChildShutdown({
    signals: process,
    stdout: process.stdout,
    close: () => child.close(),
    log: (text) => console.error(text),
    exit: (code) => process.exit(code),
  });
  try {
    await serveLines(
      server,
      input,
      (frame) => process.stdout.write(`${frame}\n`),
      (m) => logger.warn(m),
    );
  } finally {
    await child.close();
    journal?.close();
  }
  return 0;
}
