#!/usr/bin/env node
// The CLI composition root: the one file that reads `process.env`, builds the concrete runtime
// (hc client, file mailbox store, peer service) and hands it to `runCommand`. It never imports pi;
// the runtime it wires is the same one the extension uses, with a stdout Notifier in place of pi's.
//   node src/cli/main.ts --help lists the commands; they are defined in commands.ts.
// With the PELEGATE_* child contract in the environment (a delegated Claude Code child), `mcp`,
// `hook rewake` and `hook stop` run the child half in child-main.ts instead; without it, `mcp` runs
// the Claude Code owner (owner-main.ts) and `hook rewake` also waits on the owner wake queue; see
// docs/cli.md.

import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir, hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHcClient } from "../backend/hc-client.ts";
import { claudeMcpConfig } from "../core/claude-launch.ts";
import { resolveHcEndpoint } from "../backend/hc-endpoint.ts";
import { hasChildContract, readProcessEnv, resolveDataRoot } from "../adapters/env-reader.ts";
import { openOwnerWakeQueue, ownerWakeKey } from "../adapters/claude-owner-notifier.ts";
import { createNodeLaunchHost, nodeEndpointFs, nodeIds } from "../adapters/host.ts";
import { resolveHostIdentity } from "../adapters/host-identity.ts";
import { createNodeClock } from "../adapters/node-clock.ts";
import { BUNDLED_AGENTS_DIR } from "../definitions/bundled.ts";
import { KINDS } from "../kinds/registry.ts";
import type { LogFields, Logger } from "../ports/runtime.ts";
import { fileReaders, loadSettings, piSettingsPaths } from "../settings/sources.ts";
import type { Settings } from "../settings/schema.ts";
import { PeerServiceImpl } from "../services/peers.ts";
import { createProcessJournal } from "../store/journal-notifier.ts";
import { claimProcessLock, ProcessLockOccupiedError } from "../store/lock.ts";
import { FileMailboxStore, isSessionId } from "../store/mailbox.ts";
import { FilePeerInboxCollector } from "../store/peer-gc.ts";
import { parseArgs, type Command } from "./args.ts";
import { childRewake, childStop, openChildMcp, watchChildShutdown } from "./child-main.ts";
import { flushStreams } from "./stdio.ts";
import { resolveAgentDir, resolveHookSession, resolveName } from "./config.ts";
import {
  collectText,
  hookSettings,
  isRewakeInvocation,
  isStopInvocation,
  keepPeerLabels,
  parseHookInput,
  rewakeExit,
  stopExit,
} from "./hook.ts";
import { createMcpServer, serveLines } from "./mcp.ts";
import { mcpTools } from "./mcp-tools.ts";
import { openOwnerMcp } from "./owner-main.ts";
import { FirstNoticeNotifier, withoutRefusalAlerts, withoutRefusalLogs } from "./notifier.ts";
import { EXIT_USAGE, runCommand } from "./run.ts";

const SETTINGS_INDENT = "  ";
const STDIN_CAP_MS = 2000; // pelegate-protocol: a hook's stdin is written at once; a silent one is ignored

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

function packageVersion(): string {
  const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  return (JSON.parse(raw) as { version: string }).version;
}

/**
 * This process's change-journal notifier (#254): one per process, shared by every store it builds.
 * The host identity is resolved lazily, on the first announced write, so a process that never
 * writes touches no state file; `journal.mode` = `scan` never touches the disk at all.
 */
function journalNotifier(o: {
  env: ReturnType<typeof readProcessEnv>;
  dataRoot: string;
  settings: () => Settings;
  clock: ReturnType<typeof createNodeClock>;
  logger: Logger;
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
    version: packageVersion(),
    ...(o.sessionId === undefined ? {} : { sessionId: o.sessionId }),
  });
}

/** The hook's stdin payload, or "" when stdin is a terminal or stays silent past the cap. */
async function readHookStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const read = collectText(process.stdin);
  const cap = new Promise<string>((resolve) => setTimeout(() => resolve(""), STDIN_CAP_MS).unref());
  return Promise.race([read, cap]);
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2); // pelegate-protocol: node, script
  // `hook rewake` exits 2 only on a delivery; any failure, even a parse error, exits 0 with a line.
  if (isRewakeInvocation(argv))
    return rewakeExit(
      (io) => run(argv, io.err, io.deliver),
      (t) => console.error(t),
    );
  // `hook stop` always exits 0 (it blocks a stop only to deliver queued injections); a failure says so on one stderr line.
  if (isStopInvocation(argv))
    return stopExit(
      () => run(argv),
      (t) => console.error(t),
    );
  return run(argv);
}

/** `err` is where stderr text goes; `deliver` is where `hook rewake` writes the delivered text, which `rewakeExit` leads with the notice. */
async function run(
  argv: string[],
  err: (text: string) => void = (text) => console.error(text),
  deliver: (text: string) => void = err,
): Promise<number> {
  const parsed = parseArgs(argv, packageVersion());
  if (!parsed.ok) {
    (parsed.help ? console.log : console.error)(parsed.message);
    return parsed.help ? 0 : EXIT_USAGE;
  }
  const command = parsed.args.command;
  if (command.name === "hook" && command.action === "settings") {
    const mainPath = fileURLToPath(import.meta.url);
    console.log(
      JSON.stringify(hookSettings({ nodePath: process.execPath, mainPath }), null, SETTINGS_INDENT),
    );
    return 0;
  }
  if (command.name === "hook" && command.action === "mcp-config") {
    const mainPath = fileURLToPath(import.meta.url);
    console.log(
      JSON.stringify(
        claudeMcpConfig({ nodePath: process.execPath, mainPath }),
        null,
        SETTINGS_INDENT,
      ),
    );
    return 0;
  }
  const env = readProcessEnv();
  const childMode = hasChildContract(env);
  const ownerMcp = command.name === "mcp" && !childMode;
  // Project settings and definitions apply to a Claude owner only when the user vouches for the
  // project (the CLI has no trust prompt); the open question is recorded in owner-main.ts.
  const projectTrusted = ownerMcp && env.PELEGATE_CLI_PROJECT_TRUSTED === "1";
  // Outside a delegated child there is nothing to record when a turn ends.
  if (command.name === "hook" && command.action === "stop" && !childMode) return 0;
  // TODO(#65): `/clear` gives the session a new id; a rewake armed under it leaves
  // messages addressed to the old id in the old inbox. Current behavior: left until collection.
  const hookInput = command.name === "hook" ? parseHookInput(await readHookStdin()) : {};
  const session = resolveHookSession(env, hookInput.sessionId);
  if (!session.ok) {
    console.error(session.message);
    return EXIT_USAGE;
  }
  if (!isSessionId(session.value.sessionId)) {
    console.error(
      `Session id ${JSON.stringify(session.value.sessionId)} cannot name an inbox: it must start with a letter or digit and contain only letters, digits, dots, underscores and dashes. Action: set PELEGATE_CLI_SESSION_ID to such an id (a UUID is fine) and run again.`,
    );
    return EXIT_USAGE;
  }
  const clock = createNodeClock();
  const cwd = process.cwd();
  const agentDir = resolveAgentDir(env, homedir());
  const dataRoot = resolveDataRoot(env, agentDir, { home: homedir(), cwd });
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
  // Settings come from pi's files so the CLI honours the same `pelegate` keys; the project layer
  // is applied only for a Claude owner with PELEGATE_CLI_PROJECT_TRUSTED=1.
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
  const hc = createHcClient({ endpoint, env, clock, settings: settings.hc, logger });
  const name = resolveName(env, session.value.host, endpoint.callerTerminalId);
  const { sessionId } = session.value;
  const claimRewakeGuard = (key: string = sessionId): (() => void) | undefined => {
    const path = join(dataRoot, "locks", `hook-${createHash("sha256").update(key).digest("hex")}`);
    try {
      return claimProcessLock(path, { name: "rewake watch" });
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError) return undefined;
      throw error;
    }
  };
  if (childMode && (command.name === "mcp" || command.name === "hook")) {
    try {
      return await runChild(command, {
        ctx: {
          env,
          agentDir,
          dataRoot,
          cwd,
          clock,
          sessionId: command.name === "mcp" ? (env.CLAUDE_CODE_SESSION_ID ?? sessionId) : sessionId,
          ...(endpoint.callerTerminalId !== undefined
            ? { terminalId: endpoint.callerTerminalId }
            : {}),
        },
        hc,
        logger,
        settings,
        hookInput,
        claimRewakeGuard,
        err,
        deliver,
      });
    } finally {
      await hc.close();
    }
  }
  const journal = journalNotifier({
    env,
    dataRoot,
    settings: () => settings,
    clock,
    logger,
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
  // TODO(#62): the peer service's error actions are written for pi users
  // ("run /reload", "start pi inside an hc terminal"); the CLI prints them unchanged.
  const peers = new PeerServiceImpl({
    clock,
    ids: nodeIds,
    logger,
    trace: { emit() {} },
    settings,
    identity,
    pelegateVersion: packageVersion(),
    hc: hook ? keepPeerLabels(hc) : hc,
    store,
    notifier,
    collector: new FilePeerInboxCollector({
      peersRoot: join(dataRoot, "peers"),
      dataRoot,
      store,
      settings: () => settings,
    }),
    sessionName: () => name,
  });
  try {
    return await runCommand(parsed.args.command, parsed.args.output, {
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
      // Only a non-child `hook rewake` reads the owner wake queue; a failure to open it (a link
      // under the data root) is reported by rewakeExit as one stderr line.
      ...(hook && command.name === "hook" && command.action === "rewake"
        ? { ownerWake: openOwnerWakeQueue(dataRoot, wakeKey, (m) => logger.warn(m)) }
        : {}),
      serveMcp: async () => {
        const piExtension = piExtensionPath();
        const owner = ownerMcp
          ? openOwnerMcp({
              env,
              ...(piExtension === undefined ? {} : { extensionPath: piExtension }),
              claudeMainPath: fileURLToPath(import.meta.url),
              bundledAgentsDir: BUNDLED_AGENTS_DIR,
              host: createNodeLaunchHost(env),
              agentDir,
              cwd,
              clock,
              ids: nodeIds,
              logger,
              pelegateVersion: packageVersion(),
              settings,
              identity,
              hc,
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
          info: { name: "pelegate", version: packageVersion() },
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
  }
}

/** The delegated-child commands (the PELEGATE_* contract is in the environment). */
async function runChild(
  command: Command,
  deps: {
    ctx: Parameters<typeof childRewake>[0]["ctx"];
    hc: ReturnType<typeof createHcClient>;
    logger: Logger;
    settings: Parameters<typeof openChildMcp>[0]["settings"];
    hookInput: ReturnType<typeof parseHookInput>;
    claimRewakeGuard: (key?: string) => (() => void) | undefined;
    err: (text: string) => void;
    deliver: (text: string) => void;
  },
): Promise<number> {
  const { ctx, logger } = deps;
  if (command.name === "hook" && command.action === "rewake")
    return childRewake({
      ctx,
      timeoutMs: command.timeoutMs,
      claimGuard: deps.claimRewakeGuard,
      err: deps.err,
      deliver: deps.deliver,
    });
  if (command.name === "hook") {
    childStop({ ctx, input: deps.hookInput, err: (text) => console.error(text) });
    return 0;
  }
  let child: ReturnType<typeof openChildMcp>;
  try {
    child = openChildMcp({
      ctx,
      ids: nodeIds,
      logger,
      pelegateVersion: packageVersion(),
      settings: deps.settings,
      hc: deps.hc,
      realCwd: () => nodeEndpointFs.realpath(ctx.cwd),
      notices: (settings) =>
        journalNotifier({
          env: ctx.env,
          dataRoot: ctx.dataRoot,
          settings,
          clock: ctx.clock,
          logger,
          sessionId: ctx.sessionId,
        }).notices,
    });
  } catch (error) {
    console.error(`pelegate mcp: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_USAGE;
  }
  const server = createMcpServer({
    tools: child.tools,
    info: { name: "pelegate", version: packageVersion() },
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
  }
  return 0;
}

process.exitCode = await main();
// A pending hc socket or timer must not keep the process alive after the command is done, but the
// output written so far must reach a pipe first.
await flushStreams([process.stdout, process.stderr]);
process.exit();
