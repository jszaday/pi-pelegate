#!/usr/bin/env node
// The CLI composition root: the one file that reads `process.env` and `process.argv`. It parses the
// command, answers what needs no runtime (help, usage errors, `hook settings`, `hook mcp-config`),
// resolves the session and hands over to the module that runs the command. It never imports pi.
//   node src/cli/main.ts --help lists the commands; they are defined in commands.ts.
//
// Every hook is a fresh process, so what a command does not need is not loaded (#149): the modules
// that run commands are imported with a literal `import()` where they are used, and nothing
// imported statically here may reach typebox. test/cli-modules.test.ts pins what each path loads.
// - `hook rewake`, `hook prompt` and `hook stop` with the PELEGATE_* child contract in the environment (a delegated
//   Claude Code child): child-main.ts, which needs only the child's file queues.
// - `trace`: trace.ts over the trace modules of store/ and core/; it needs neither a session nor hc.
// - `status-line`: status-line.ts, which reads one file.
// - Everything else: session-main.ts, with the settings, the hc client and the stores.
// A failed `import()` rejects like any other error of the command: `rewakeExit` and `stopExit` turn it
// into one stderr line and exit 0, so it is never taken for a wake (exit 2); other commands exit 1.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { applyPins, claudeMcpConfig } from "../core/claude-launch.ts";
import { hasChildContract, readProcessEnv, resolveDataRoot } from "../adapters/env-reader.ts";
import { createNodeClock } from "../adapters/node-clock.ts";
import { isSessionId } from "../store/paths.ts";
import { parseArgs, type OutputMode, type TraceCommand } from "./args.ts";
import { flushStreams } from "./stdio.ts";
import { resolveAgentDir, resolveHookSession, resolveSession } from "./config.ts";
import {
  collectText,
  hookSettings,
  isPromptInvocation,
  isRewakeInvocation,
  isStopInvocation,
  parseHookInput,
  promptExit,
  rewakeExit,
  stopExit,
  type RewakeIo,
} from "./hook.ts";
import { EXIT_USAGE } from "./run.ts";

const SETTINGS_INDENT = "  ";
const STDIN_CAP_MS = 2000; // pelegate-protocol: a hook's stdin is written at once; a silent one is ignored

function packageVersion(): string {
  const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  return (JSON.parse(raw) as { version: string }).version;
}

/** Awaits a lazy import; a module that cannot be loaded is a broken install, whatever the command. */
async function load<T>(module: Promise<T>): Promise<T> {
  try {
    return await module;
  } catch (error) {
    throw new Error(
      `cannot load pelegate: ${error instanceof Error ? error.message : String(error)} Action: reinstall the package (npm install --global @jszaday/pelegate), or run npm ci in a checkout.`,
      { cause: error },
    );
  }
}

/** The hook's stdin payload, or "" when stdin is a terminal or stays silent past the cap. */
async function readHookStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const read = collectText(process.stdin);
  const cap = new Promise<string>((resolve) => setTimeout(() => resolve(""), STDIN_CAP_MS).unref());
  return Promise.race([read, cap]);
}

/** A delegated child's variables from its own command line, which win over the environment. */
const PINNED = applyPins(process.argv.slice(2), readProcessEnv()); // pelegate-protocol: node, script

async function main(): Promise<number> {
  const { argv } = PINNED;
  // `hook rewake` exits 2 only on a delivery; any failure, even a parse error, exits 0 with a line.
  if (isRewakeInvocation(argv))
    return rewakeExit(
      (io) => run(argv, io.err, io.deliver),
      (t) => console.error(t),
      () => flushStreams([process.stderr]),
    );
  // `hook stop` always exits 0 (it blocks a stop only to deliver queued injections); a failure says so on one stderr line.
  if (isStopInvocation(argv))
    return stopExit(
      () => run(argv),
      (t) => console.error(t),
    );
  // `hook prompt` always exits 0: on UserPromptSubmit, exit 2 would block the prompt.
  if (isPromptInvocation(argv))
    return promptExit(
      () => run(argv),
      (t) => console.error(t),
    );
  return run(argv);
}

/** `err` is where stderr text goes; `deliver` is where `hook rewake` writes the delivered text, which `rewakeExit` leads with the notice. */
async function run(
  argv: string[],
  err: (text: string) => void = (text) => console.error(text),
  deliver: RewakeIo["deliver"] = err,
): Promise<number> {
  const version = packageVersion();
  const parsed = parseArgs(argv, version);
  if (!parsed.ok) {
    (parsed.help ? console.log : console.error)(parsed.message);
    return parsed.help ? 0 : EXIT_USAGE;
  }
  const { command, output } = parsed.args;
  const mainPath = fileURLToPath(import.meta.url);
  if (command.name === "hook" && command.action === "settings") {
    console.log(
      JSON.stringify(hookSettings({ nodePath: process.execPath, mainPath }), null, SETTINGS_INDENT),
    );
    return 0;
  }
  if (command.name === "hook" && command.action === "mcp-config") {
    console.log(
      JSON.stringify(
        claudeMcpConfig({ nodePath: process.execPath, mainPath }),
        null,
        SETTINGS_INDENT,
      ),
    );
    return 0;
  }
  const env = PINNED.env;
  if (command.name === "trace") return runTraceCommand(command, output, env, err);
  if (command.name === "status-line") return runStatusLine(env);
  const childMode = hasChildContract(env);
  // An owner's (or any other session's) turn hooks only mark the turn and confirm delivered texts.
  if (
    command.name === "hook" &&
    (command.action === "stop" || command.action === "prompt") &&
    !childMode
  )
    return runOwnerTurn(command.action, env);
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
  const { sessionId } = session.value;
  const { claimProcessLock, ProcessLockOccupiedError } = await load(import("../store/lock.ts"));
  const claimRewakeGuard = (key: string = sessionId): (() => void) | undefined => {
    const path = join(dataRoot, "locks", `hook-${createHash("sha256").update(key).digest("hex")}`);
    try {
      return claimProcessLock(path, { name: "rewake watch" });
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError) return undefined;
      throw error;
    }
  };
  if (childMode && command.name === "hook") {
    const { childPrompt, childRewake, childStop } = await load(import("./child-main.ts"));
    const ctx = { env, agentDir, dataRoot, cwd, clock, sessionId };
    if (command.action === "rewake")
      return childRewake({ ctx, timeoutMs: command.timeoutMs, err, deliver });
    if (command.action === "prompt") {
      childPrompt({
        ctx,
        input: hookInput,
        err: (text) => console.error(text),
      });
      return 0;
    }
    childStop({ ctx, input: hookInput, err: (text) => console.error(text) });
    return 0;
  }
  const { runSession } = await load(import("./session-main.ts"));
  return runSession({
    command,
    output,
    env,
    childMode,
    session: session.value,
    clock,
    cwd,
    agentDir,
    dataRoot,
    version,
    mainPath,
    claimRewakeGuard,
    err,
    deliver,
    ...(hookInput.source === undefined ? {} : { hookSource: hookInput.source }),
  });
}

/**
 * `trace status|keep|export|clear`. SIGINT and SIGTERM end a `keep` that waits, which then cleans up. An
 * `export` does not wait, so it finishes its file first and never leaves a part of one.
 */
async function runTraceCommand(
  command: TraceCommand,
  output: OutputMode,
  env: ReturnType<typeof readProcessEnv>,
  err: (text: string) => void,
): Promise<number> {
  const [{ runTrace }, files, reading, keeping, kept, converter] = await load(
    Promise.all([
      import("./trace.ts"),
      import("../store/trace-files.ts"),
      import("../store/trace-read.ts"),
      import("../store/trace-keep.ts"),
      import("../store/trace-kept.ts"),
      import("../core/trace-export.ts"),
    ]),
  );
  const home = homedir();
  const cwd = process.cwd();
  const agentDir = resolveAgentDir(env, home);
  const abort = new AbortController();
  if (command.action === "keep" || command.action === "export")
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => abort.abort());
  return runTrace({
    command,
    output,
    agentDir,
    cwd,
    dataRoot: resolveDataRoot(env, agentDir, { home, cwd }),
    tools: {
      traceDirectories: files.traceDirectories,
      readTraceDirectory: reading.readTraceDirectory,
      listKeptTraces: kept.listKeptTraces,
      keepTrace: keeping.keepTrace,
      clearTrace: kept.clearTrace,
      exportTrace: converter.exportTrace,
    },
    now: () => createNodeClock().now(),
    signal: abort.signal,
    out: (text) => console.log(text),
    err,
  });
}

/**
 * `status-line` exits 0 and prints the line or nothing: whatever it says otherwise would stand
 * under the user's prompt. PELEGATE_CLI_DEBUG says on stderr why there is no line.
 */
async function runStatusLine(env: ReturnType<typeof readProcessEnv>): Promise<number> {
  try {
    const input = parseHookInput(await readHookStdin());
    const { ownerViewPath, statusLine } = await load(import("./status-line.ts"));
    // An explicit id wins over stdin, as in the MCP server, which never sees stdin's.
    const session = env.PELEGATE_CLI_SESSION_ID
      ? resolveSession(env)
      : resolveHookSession(env, input.sessionId);
    const home = homedir();
    const place = {
      dataRoot: resolveDataRoot(env, resolveAgentDir(env, home), { home, cwd: process.cwd() }),
      host: hostname(),
      env,
      sessionId: session.ok ? session.value.sessionId : "",
    };
    const text = await statusLine(place, createNodeClock().now());
    if (text !== "") console.log(text);
    else if (env.PELEGATE_CLI_DEBUG)
      console.error(
        `pelegate status-line: nothing to show: no agents in ${ownerViewPath(place)}, or no running pelegate MCP server keeps that file.`,
      );
  } catch (error) {
    if (env.PELEGATE_CLI_DEBUG)
      console.error(
        `pelegate status-line: ${error instanceof Error ? error.message : String(error)}`,
      );
  }
  return 0;
}

/**
 * `hook prompt` and `hook stop` outside a delegated child (owner-hook.ts). Without a session id there
 * is nothing to mark, and nothing is said.
 */
async function runOwnerTurn(
  action: "prompt" | "stop",
  env: ReturnType<typeof readProcessEnv>,
): Promise<number> {
  const input = parseHookInput(await readHookStdin());
  const session = resolveHookSession(env, input.sessionId);
  if (!session.ok || !isSessionId(session.value.sessionId)) return 0;
  const { ownerTurn } = await load(import("./owner-hook.ts"));
  const home = homedir();
  return ownerTurn({
    action,
    dataRoot: resolveDataRoot(env, resolveAgentDir(env, home), { home, cwd: process.cwd() }),
    sessionId: session.value.sessionId,
    prompt: input.prompt ?? "",
    now: createNodeClock().now(),
    err: (text) => console.error(text),
  });
}

process.exitCode = await main();
// A pending hc socket or timer must not keep the process alive after the command is done, but the
// output written so far must reach a pipe first.
await flushStreams([process.stdout, process.stderr]);
process.exit();
