#!/usr/bin/env node
// The CLI composition root: the one file that reads `process.env`, builds the concrete runtime
// (hc client, file mailbox store, peer service) and hands it to `runCommand`. It never imports pi;
// the runtime it wires is the same one the extension uses, with a stdout Notifier in place of pi's.
//   node src/cli/main.ts whoami | peers | message <peer> <text...> | watch [--timeout-ms N] | mcp

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHcClient } from "../backend/hc-client.ts";
import { resolveHcEndpoint } from "../backend/hc-endpoint.ts";
import { readProcessEnv } from "../adapters/env-reader.ts";
import { nodeEndpointFs, nodeIds } from "../adapters/host.ts";
import { createNodeClock } from "../adapters/node-clock.ts";
import { KINDS } from "../kinds/registry.ts";
import type { LogFields, Logger } from "../ports/runtime.ts";
import { fileReaders, loadSettings } from "../settings/sources.ts";
import { PeerServiceImpl } from "../services/peers.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { FilePeerInboxCollector } from "../store/peer-gc.ts";
import { parseArgs } from "./args.ts";
import { resolveAgentDir, resolveName, resolveSession } from "./config.ts";
import { createMcpServer, serveLines } from "./mcp.ts";
import { mcpTools } from "./mcp-tools.ts";
import { FirstNoticeNotifier } from "./notifier.ts";
import { EXIT_USAGE, runCommand } from "./run.ts";

function packageVersion(): string {
  const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  return (JSON.parse(raw) as { version: string }).version;
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2)); // pelegate-protocol: node, script
  if (!parsed.ok) {
    (parsed.help ? console.log : console.error)(parsed.message);
    return parsed.help ? 0 : EXIT_USAGE;
  }
  const env = readProcessEnv();
  const session = resolveSession(env);
  if (!session.ok) {
    console.error(session.message);
    return EXIT_USAGE;
  }
  const clock = createNodeClock();
  const cwd = process.cwd();
  const agentDir = resolveAgentDir(env, homedir());
  const debug = env.PELEGATE_CLI_DEBUG !== undefined && env.PELEGATE_CLI_DEBUG !== "";
  const line = (level: string, message: string, fields?: LogFields) =>
    console.error(`${level}: ${message}${fields ? ` ${JSON.stringify(fields)}` : ""}`);
  const logger: Logger = {
    debug: (m, f) => debug && line("debug", m, f),
    info: (m, f) => debug && line("info", m, f),
    warn: (m, f) => line("warn", m, f),
    error: (m, f) => line("error", m, f),
  };
  // Settings come from pi's files so the CLI honours the same `pelegate` keys; the project layer
  // is never applied (the CLI has no trust prompt).
  const { settings, issues } = loadSettings(
    fileReaders({ agentDir, projectDir: cwd, isProjectTrusted: () => false }),
  );
  for (const issue of issues)
    if (issue.layer !== "project")
      logger.warn(`settings ${issue.key} (${issue.layer}): ${issue.message}`);

  const endpoint = resolveHcEndpoint(
    { env, socketPathSetting: settings.hc.socketPath, uid: process.getuid?.() ?? 0 },
    nodeEndpointFs,
  );
  const hc = createHcClient({ endpoint, env, clock, settings: settings.hc, logger });
  const name = resolveName(env, session.value.host, endpoint.callerTerminalId);
  const { sessionId } = session.value;
  const dataRoot = join(agentDir, "pelegate");
  const store = new FileMailboxStore({
    mailboxRoot: join(dataRoot, "mailboxes"),
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock,
    logger,
  });
  const notifier = new FirstNoticeNotifier((text, level) => console.error(`[${level}] ${text}`));
  const identity = {
    role: "owner" as const,
    sessionId,
    cwd,
    agentDir,
    scopeId: sessionId,
    depth: 0,
    ...(endpoint.callerTerminalId !== undefined ? { terminalId: endpoint.callerTerminalId } : {}),
  };
  // TODO(cli-peer-service-pi-wording): the peer service's error actions are written for pi users
  // ("run /reload", "start pi inside an hc terminal"); the CLI prints them unchanged.
  const peers = new PeerServiceImpl({
    clock,
    ids: nodeIds,
    logger,
    trace: { emit() {} },
    settings,
    identity,
    pelegateVersion: packageVersion(),
    hc,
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
      err: (text) => console.error(text),
      serveMcp: async () => {
        const server = createMcpServer({
          tools: mcpTools({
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
        await serveLines(server, input, (frame) => process.stdout.write(`${frame}\n`));
      },
    });
  } finally {
    await hc.close();
  }
}

process.exitCode = await main();
// A pending hc socket or timer must not keep the process alive after the command is done.
process.exit();
