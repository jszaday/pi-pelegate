#!/usr/bin/env node
// The CLI composition root: the one file that reads `process.env`, builds the concrete runtime
// (hc client, file mailbox store, peer service) and hands it to `runCommand`. It never imports pi;
// the runtime it wires is the same one the extension uses, with a stdout Notifier in place of pi's.
//   node src/cli/main.ts --help lists the commands; they are defined in commands.ts.
// With the PELEGATE_* child contract in the environment (a delegated Claude Code child), `mcp`,
// `hook rewake` and `hook stop` run the child half in child-main.ts instead; without it, `mcp` runs
// the Claude Code owner (owner-main.ts) and `hook rewake` also waits on the owner wake queue; see
// docs/cli.md.

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { createHcClient } from "../backend/hc-client.ts";
import { claudeMcpConfig } from "../core/claude-launch.ts";
import { GUARD_POLL_MS, nodeGuardHost, runGuard } from "../adapters/freehand-guard.ts";
import { startFreehandGuard } from "../adapters/freehand-guard-client.ts";
import { spawnFreehand } from "../adapters/freehand-process.ts";
import { callToolSocket } from "../adapters/tool-transport.ts";
import {
  CALLS_DIR_ENV,
  CALLS_RUN_ENV,
  callDriver,
  openFreehandCalls,
} from "../adapters/freehand-calls.ts";
import {
  appendRefusalLine,
  FREEHAND_POLICY_COMMAND,
  runPolicyHook,
} from "../adapters/freehand-policy-hook.ts";
import { resolveHcEndpoint } from "../backend/hc-endpoint.ts";
import { hasChildContract, readProcessEnv, resolveDataRoot } from "../adapters/env-reader.ts";
import { openOwnerWakeQueue, ownerWakeKey } from "../adapters/claude-owner-notifier.ts";
import { createNodeLaunchHost, nodeEndpointFs, nodeIds } from "../adapters/host.ts";
import { createNodeClock } from "../adapters/node-clock.ts";
import { BUNDLED_AGENTS_DIR } from "../definitions/bundled.ts";
import { KINDS } from "../kinds/registry.ts";
import type { LogFields, Logger } from "../ports/runtime.ts";
import { fileReaders, loadSettings, piSettingsPaths } from "../settings/sources.ts";
import { PeerServiceImpl } from "../services/peers.ts";
import { claimProcessLock, ProcessLockOccupiedError } from "../store/lock.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { FilePeerInboxCollector } from "../store/peer-gc.ts";
import { parseArgs, type Command } from "./args.ts";
import { childRewake, childStop, openChildMcp, watchChildShutdown } from "./child-main.ts";
import {
  openFreehandChild,
  parseFreehandChildArgs,
  watchFreehandSignals,
} from "./freehand-main.ts";
import { CHILD_CALL_COMMAND, runChildCall, shellQuote } from "./freehand-call.ts";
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
import { runToolClient } from "./tool-client.ts";
import { mcpTools } from "./mcp-tools.ts";
import { openOwnerMcp } from "./owner-main.ts";
import { runFreehandOwner } from "./freehand-owner-main.ts";
import type { StartToolServer } from "../ports/tool-server.ts";
import { FirstNoticeNotifier, withoutRefusalAlerts, withoutRefusalLogs } from "./notifier.ts";
import { EXIT_USAGE, runCommand } from "./run.ts";

const SETTINGS_INDENT = "  ";
const KEEPALIVE_MS = 3_600_000; // pelegate-protocol: a held timer keeps the FreeHand driver alive between turns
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
  // The internal FreeHand driver (docs/cli.md); not a user command, so it is not in commands.ts.
  if (argv[0] === "freehand-child") return runFreehandChild(argv.slice(1));
  // `child notify|ask|attach`: the owner tools from a FreeHand child's shell (docs/cli.md); internal too.
  if (argv[0] === CHILD_CALL_COMMAND) return runFreehandCall(argv.slice(1));
  // FreeHand's `pre_bash` hook for the command policy (docs/cli.md); also internal.
  if (argv[0] === FREEHAND_POLICY_COMMAND) return runFreehandPolicy(argv.slice(1));
  if (argv[0] === "freehand-guard") return runFreehandGuard(argv.slice(1));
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
  // `tool` talks to the owner's socket only: no session, hc or peer service is built for it.
  if (command.name === "tool")
    return runToolClient(command, {
      env: readProcessEnv(),
      readStdin: () => collectText(process.stdin),
      call: callToolSocket,
      out: (text) => console.log(text),
      err,
    });
  // `pelegate freehand` has its own identity (a stable owner id), so it needs no session id in the env.
  if (command.name === "freehand") return runFreehandLauncher(command, err);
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
    { env, socketPathSetting: settings.hc.socketPath, uid: process.getuid?.() ?? 0 },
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
  const store = new FileMailboxStore({
    mailboxRoot: join(dataRoot, "mailboxes"),
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock,
    logger,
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
    await hc.close();
  }
}

/**
 * The owner-tool server the FreeHand launcher serves to its model's shell (`pelegate tool`, issue
 * #98). The implementation lands from the tool-server adapter; until then the launcher refuses to
 * start with the cause and the action instead of running without tools.
 */
const startToolServer: StartToolServer = async () => {
  throw new Error(
    "this build has no owner-tool server (adapters/tool-server.ts, issue #98) yet, so FreeHand's shell could not call the owner tools. Action: use a build that includes it.",
  );
};

/** `pelegate freehand`: the interactive FreeHand owner (docs/cli.md, "FreeHand as an owner"). */
async function runFreehandLauncher(
  command: Extract<Command, { name: "freehand" }>,
  err: (text: string) => void,
): Promise<number> {
  const env = readProcessEnv();
  const clock = createNodeClock();
  const cwd = process.cwd();
  const agentDir = resolveAgentDir(env, homedir());
  const dataRoot = resolveDataRoot(env, agentDir, { home: homedir(), cwd });
  const debug = env.PELEGATE_CLI_DEBUG !== undefined && env.PELEGATE_CLI_DEBUG !== "";
  const line = (level: string, message: string, fields?: LogFields) =>
    err(`${level}: ${message}${fields ? ` ${JSON.stringify(fields)}` : ""}`);
  const logger: Logger = {
    debug: (m, f) => debug && line("debug", m, f),
    info: (m, f) => debug && line("info", m, f),
    warn: (m, f) => line("warn", m, f),
    error: (m, f) => line("error", m, f),
  };
  // Project settings are never applied here: the launcher has no project trust of its own.
  const { settings, issues } = loadSettings(
    fileReaders({ ...piSettingsPaths(agentDir, cwd), isProjectTrusted: () => false }),
  );
  for (const issue of issues)
    if (issue.layer !== "project")
      logger.warn(`settings ${issue.key} (${issue.layer}): ${issue.message}`);
  const endpoint = resolveHcEndpoint(
    { env, socketPathSetting: settings.hc.socketPath, uid: process.getuid?.() ?? 0 },
    nodeEndpointFs,
  );
  const hc = createHcClient({ endpoint, env, clock, settings: settings.hc, logger });
  const rawHome = env.FREEHAND_HOME;
  const freehandHome =
    rawHome === undefined || rawHome === ""
      ? join(homedir(), ".freehand")
      : rawHome === "~"
        ? homedir()
        : rawHome.startsWith("~/")
          ? join(homedir(), rawHome.slice("~/".length))
          : isAbsolute(rawHome)
            ? rawHome
            : resolvePath(cwd, rawHome);
  const input = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  const closed = new Promise<undefined>((resolve) => input.once("close", () => resolve(undefined)));
  const piExtension = piExtensionPath();
  try {
    return await runFreehandOwner({
      args: command,
      env,
      freehandHome,
      cwd,
      agentDir,
      dataRoot,
      clock,
      ids: nodeIds,
      logger,
      settings,
      hc,
      ...(endpoint.callerTerminalId !== undefined ? { terminalId: endpoint.callerTerminalId } : {}),
      peerName: resolveName(env, "cli", endpoint.callerTerminalId).replace(/^cli-/, "freehand-"),
      pelegateVersion: packageVersion(),
      bundledAgentsDir: BUNDLED_AGENTS_DIR,
      nodePath: process.execPath,
      nodeArgs: [...process.execArgv, "--no-warnings"],
      mainPath: fileURLToPath(import.meta.url),
      startToolServer,
      ...(piExtension === undefined ? {} : { extensionPath: piExtension }),
      claudeMainPath: fileURLToPath(import.meta.url),
      host: createNodeLaunchHost(env),
      io: {
        out: (text) => void process.stdout.write(text),
        err: (text) => err(text),
        ask: (question) =>
          Promise.race([
            new Promise<string>((resolve) => input.question(question, resolve)),
            closed,
          ]),
        lines: () => input[Symbol.asyncIterator](),
        interactive: process.stdin.isTTY === true,
      },
      signals: process,
    });
  } finally {
    input.close();
    await hc.close();
  }
}

/** `pelegate child notify|ask|attach`: hands one call to the driver through the call queue and prints its answer. */
async function runFreehandCall(argv: string[]): Promise<number> {
  const env = readProcessEnv();
  const clock = createNodeClock();
  return runChildCall(argv, {
    absolute: (path) => resolvePath(process.cwd(), path),
    out: (text) => console.log(text),
    err: (text) => console.error(text),
    async call(tool, args) {
      const dir = env[CALLS_DIR_ENV];
      const runId = env[CALLS_RUN_ENV];
      if (dir === undefined || dir === "" || runId === undefined || runId === "")
        throw new Error(
          `${CALLS_DIR_ENV} and ${CALLS_RUN_ENV} are not set, so this shell is not a delegated FreeHand child's. Action: this command only works from the shell of a FreeHand agent started by delegate_agent; do not run it by hand.`,
        );
      return callDriver({
        queues: openFreehandCalls(dir, process.getuid?.(), (m) => console.error(m)),
        runId,
        tool,
        args,
        clock,
      });
    },
  });
}

const realpathOrSelf = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * FreeHand's `pre_bash` hook: reads FreeHand's JSON event on stdin and exits non-zero, with the
 * reason on stderr, to refuse the command. Anything unexpected refuses; see adapters/freehand-policy-hook.ts.
 */
async function runFreehandPolicy(argv: string[]): Promise<number> {
  let stdin = "";
  try {
    stdin = readFileSync(0, "utf8");
  } catch {
    // an unreadable stdin reaches the hook as an empty event, which it refuses
  }
  const env = readProcessEnv();
  const result = runPolicyHook({
    stdin,
    argv,
    env,
    tmpdirs: [
      ...new Set([tmpdir(), realpathOrSelf(tmpdir()), ...(env.TMPDIR ? [env.TMPDIR] : [])]),
    ],
    now: () => new Date().toISOString(),
    appendLog: appendRefusalLine,
  });
  if (result.stderr !== "") console.error(result.stderr);
  return result.code;
}

/**
 * The driver of a delegated FreeHand child: runs in the child's hc terminal, hosts the child runtime
 * and starts `freehand -p --json` per turn. Returns only when its runtime failed to start; a normal
 * end is a signal (hc closing the terminal) handled by `watchFreehandSignals`.
 */
async function runFreehandChild(argv: string[]): Promise<number> {
  const args = parseFreehandChildArgs(argv);
  if (!args.ok) {
    console.error(args.message);
    return EXIT_USAGE;
  }
  const env = readProcessEnv();
  const clock = createNodeClock();
  const cwd = process.cwd();
  const agentDir = resolveAgentDir(env, homedir());
  const dataRoot = resolveDataRoot(env, agentDir, { home: homedir(), cwd });
  const debug = env.PELEGATE_CLI_DEBUG !== undefined && env.PELEGATE_CLI_DEBUG !== "";
  const line = (level: string, message: string, fields?: LogFields) =>
    console.error(`${level}: ${message}${fields ? ` ${JSON.stringify(fields)}` : ""}`);
  const logger: Logger = {
    debug: (m, f) => debug && line("debug", m, f),
    info: (m, f) => debug && line("info", m, f),
    warn: (m, f) => line("warn", m, f),
    error: (m, f) => line("error", m, f),
  };
  const { settings, issues } = loadSettings(
    fileReaders({ ...piSettingsPaths(agentDir, cwd), isProjectTrusted: () => false }),
  );
  for (const issue of issues)
    if (issue.layer !== "project")
      logger.warn(`settings ${issue.key} (${issue.layer}): ${issue.message}`);
  const endpoint = resolveHcEndpoint(
    { env, socketPathSetting: settings.hc.socketPath, uid: process.getuid?.() ?? 0 },
    nodeEndpointFs,
  );
  const hc = createHcClient({ endpoint, env, clock, settings: settings.hc, logger });
  let child: ReturnType<typeof openFreehandChild>;
  try {
    child = openFreehandChild({
      env,
      agentDir,
      dataRoot,
      cwd,
      clock,
      ids: nodeIds,
      logger,
      pelegateVersion: packageVersion(),
      settings,
      hc,
      args: args.value,
      ...(endpoint.callerTerminalId !== undefined ? { terminalId: endpoint.callerTerminalId } : {}),
      launcher: spawnFreehand,
      policyHook: {
        nodePath: process.execPath,
        nodeArgs: [...process.execArgv, "--no-warnings"], // a warning on stderr would be returned to the model as the refusal
        mainPath: fileURLToPath(import.meta.url),
        tmpdirs: [
          ...new Set([tmpdir(), realpathOrSelf(tmpdir()), ...(env.TMPDIR ? [env.TMPDIR] : [])]),
        ],
      },
      startGuard: (logPath) => {
        try {
          return startFreehandGuard({
            nodePath: process.execPath,
            mainPath: fileURLToPath(import.meta.url),
            graceMs: settings.launch.freehandGuardGraceMs,
            logPath,
            onLost: (reason) =>
              logger.warn(
                `freehand-child: the process guard stopped (${reason}). Action: if this driver is killed now, a running FreeHand is not ended for it; stop this agent and start it again.`,
              ),
          });
        } catch (error) {
          logger.warn(
            `freehand-child: the process guard could not be started (${error instanceof Error ? error.message : String(error)}). Action: a FreeHand run is not ended if this driver is killed with SIGKILL; end it by hand in that case.`,
          );
          return undefined;
        }
      },
      // hc reads the status report from the terminal's output; a pipe has no use for it.
      ...(process.stdout.isTTY
        ? { writeStatus: (text: string) => void process.stdout.write(text) }
        : {}),
      realCwd: () => nodeEndpointFs.realpath(cwd),
      cliCommand: [process.execPath, fileURLToPath(import.meta.url), CHILD_CALL_COMMAND]
        .map(shellQuote)
        .join(" "),
    });
  } catch (error) {
    console.error(
      `pelegate freehand-child: ${error instanceof Error ? error.message : String(error)}`,
    );
    await hc.close();
    return EXIT_USAGE;
  }
  watchFreehandSignals({
    signals: process,
    interrupt: () => child.interrupt(),
    close: async () => {
      await child.close();
      await hc.close();
    },
    log: (text) => console.error(text),
    exit: (code) => process.exit(code),
  });
  const startup = await child.started;
  if (startup === undefined || startup.status === "failed") {
    await child.close();
    await hc.close();
    return 1;
  }
  console.error(`pelegate: FreeHand child ready (${args.value.freehand}); waiting for requests.`);
  setInterval(() => {}, KEEPALIVE_MS);
  return new Promise<number>(() => {}); // ends through watchFreehandSignals
}

/**
 * The guard of a FreeHand driver (internal, docs/cli.md): reads the driver's run reports from stdin
 * and, when the driver is gone, ends the FreeHand group it left. Its lines go to stderr, a file the
 * driver chose.
 */
async function runFreehandGuard(argv: string[]): Promise<number> {
  const graceMs = Number(argv[0] === "--grace-ms" ? argv[1] : Number.NaN);
  if (!Number.isInteger(graceMs) || graceMs <= 0) {
    console.error(
      "pelegate freehand-guard: --grace-ms <milliseconds> is required. Action: this internal command is started by a FreeHand driver; do not run it by hand.",
    );
    return EXIT_USAGE;
  }
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const host = nodeGuardHost((text) => console.error(`${new Date().toISOString()} ${text}`));
  await runGuard(lines, host, { graceMs, pollMs: GUARD_POLL_MS });
  return 0;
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
// A pending hc socket or timer must not keep the process alive after the command is done.
process.exit();
