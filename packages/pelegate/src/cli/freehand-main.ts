// The composition of a delegated FreeHand child (docs/cli.md, "FreeHand as a delegated child"), the
// counterpart of child-main.ts for a harness that is not an MCP client. The process hc runs in the
// child's terminal is this driver: it hosts the same `ChildRuntime` as a pi child, over a
// `FreehandChildSession` that runs `freehand -p --json` once per turn. main.ts, the only file that
// reads `process.env`, builds the real dependencies and calls in here for the internal
// `freehand-child` command. FreeHand has one `bash` tool and no way to add native ones, so the child
// tools (notify_owner, await_owner, attach_handoff) reach the model through `pelegate child ...` in its
// shell: this driver serves those calls from a file queue and runs the real tools in-process
// (freehand-calls.ts, docs/cli.md).

import { join } from "node:path";
import { parseChildIdentity } from "../adapters/env-reader.ts";
import {
  CALL_TOOLS,
  CallServer,
  prepareFreehandCalls,
  type CallHandler,
} from "../adapters/freehand-calls.ts";
import { FreehandChildSession, type FreehandActivity } from "../adapters/freehand-child-session.ts";
import { FREEHAND_HOME_DIR, freehandEnv, prepareFreehandHome } from "../adapters/freehand-home.ts";
import { guardedLauncher, type FreehandGuard } from "../adapters/freehand-guard-client.ts";
import {
  createRefusalReader,
  DEFAULT_POLICY,
  policyHookCommand,
  policyIsOff,
  POLICY_LOG_FILE,
  type FreehandPolicySwitches,
} from "../adapters/freehand-policy-hook.ts";
import type { FreehandLauncher } from "../adapters/freehand-process.ts";
import { programStatusSequence } from "../adapters/freehand-status.ts";
import { KINDS } from "../kinds/registry.ts";
import type { Clock, Env, IdGen, Logger, SelfIdentity } from "../ports/runtime.ts";
import type { ChildStartup } from "../ports/services.ts";
import type { HcBackend } from "../ports/hc.ts";
import type { Settings } from "../settings/schema.ts";
import { ChildRuntime } from "../services/child-runtime.ts";
import { FileEvidenceStore } from "../store/evidence.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { resolveResultRef } from "../store/result-refs.ts";
import type { Emitter } from "./child-main.ts";
import { mcpTools } from "./mcp-tools.ts";

export interface FreehandChildArgs {
  /** Absolute path of the `freehand` executable, resolved by the owner. */
  freehand: string;
  /** The pelegate session id the owner assigned. */
  sessionId: string;
  /** Flags given to every FreeHand run (`--model X`). */
  extraArgs: string[];
  /** The definition's body. */
  instructions?: string;
  /** The command policy the definition asks for (the default when the argv says nothing). */
  policy: FreehandPolicySwitches;
}

export type FreehandArgsResult =
  | { ok: true; value: FreehandChildArgs }
  | { ok: false; message: string };

/** The driver's argv after `freehand-child`; one message names every problem. */
export function parseFreehandChildArgs(argv: readonly string[]): FreehandArgsResult {
  let freehand: string | undefined;
  let sessionId: string | undefined;
  let model: string | undefined;
  let instructions: string | undefined;
  const policy: FreehandPolicySwitches = { ...DEFAULT_POLICY };
  const problems: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    if (
      flag === "--freehand" ||
      flag === "--session-id" ||
      flag === "--model" ||
      flag === "--append-system-prompt" ||
      flag === "--policy-network" ||
      flag === "--policy-writes"
    ) {
      if (value === undefined) {
        problems.push(`${flag} needs a value`);
        continue;
      }
      i++;
      if (flag === "--freehand") freehand = value;
      else if (flag === "--session-id") sessionId = value;
      else if (flag === "--model") model = value;
      else if (flag === "--policy-network") {
        if (value === "deny" || value === "allow") policy.network = value;
        else problems.push(`--policy-network must be deny or allow, got ${JSON.stringify(value)}`);
      } else if (flag === "--policy-writes") {
        if (value === "confine" || value === "allow") policy.writes = value;
        else
          problems.push(`--policy-writes must be confine or allow, got ${JSON.stringify(value)}`);
      } else instructions = value;
    } else problems.push(`unknown argument ${JSON.stringify(flag)}`);
  }
  if (freehand === undefined || !freehand.startsWith("/"))
    problems.push("--freehand must be the absolute path of the freehand executable");
  if (sessionId === undefined || sessionId === "") problems.push("--session-id is missing");
  if (problems.length > 0)
    return {
      ok: false,
      message: `pelegate freehand-child: ${problems.join("; ")}. Action: this internal command is started by delegate_agent for a definition with harness: freehand; start the agent from its owner instead of running it by hand.`,
    };
  return {
    ok: true,
    value: {
      freehand: freehand!,
      sessionId: sessionId!,
      extraArgs: model === undefined ? [] : ["--model", model],
      policy,
      ...(instructions !== undefined ? { instructions } : {}),
    },
  };
}

export interface FreehandChildDeps {
  env: Env;
  agentDir: string;
  dataRoot: string;
  cwd: string;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  pelegateVersion: string;
  settings: Settings;
  hc: Pick<HcBackend, "get">;
  args: FreehandChildArgs;
  terminalId?: string;
  /**
   * How FreeHand starts the `pre_bash` policy hook (this program's own CLI) and the temp dirs it may
   * write to. Required unless the definition turned the policy off.
   */
  policyHook?: {
    nodePath: string;
    nodeArgs: readonly string[];
    mainPath: string;
    tmpdirs: readonly string[];
  };
  /** Replaces the process spawner (tests); the real one otherwise. */
  launcher: FreehandLauncher;
  /**
   * Starts the guard that ends a running FreeHand when this driver is killed (adapters/freehand-guard.ts),
   * logging to the given file in the child's mailbox; undefined (or absent, in tests) runs unguarded.
   */
  startGuard?(logPath: string): FreehandGuard | undefined;
  /** Writes the program-status report to the terminal (stdout when it is one); absent in tests that do not care. */
  writeStatus?(text: string): void;
  /** The canonical real path of the working directory, echoed to the owner. */
  realCwd(): string | undefined;
  /** The shell command that runs `pelegate child ...`, quoted for a shell; named in the child's preamble. */
  cliCommand?: string;
}

export interface FreehandChild {
  runtime: ChildRuntime;
  session: FreehandChildSession;
  started: Promise<ChildStartup | undefined>;
  /** Interrupts the running turn when there is one (the terminal's Ctrl-C). */
  interrupt(): void;
  close(): Promise<void>;
}

export function freehandIdentity(deps: FreehandChildDeps): SelfIdentity & {
  child: NonNullable<SelfIdentity["child"]>;
} {
  const parsed = parseChildIdentity(deps.env, {
    sessionId: deps.args.sessionId,
    cwd: deps.cwd,
    agentDir: deps.agentDir,
    dataRoot: deps.dataRoot,
    ...(deps.terminalId !== undefined ? { terminalId: deps.terminalId } : {}),
  });
  if (!parsed.ok) throw new Error(`${parsed.error.message} ${parsed.error.action}`);
  return parsed.value;
}

/** Builds the child runtime over a FreeHand session and starts it in the background. */
export function openFreehandChild(deps: FreehandChildDeps): FreehandChild {
  const { logger, clock } = deps;
  const identity = freehandIdentity(deps);
  const { dataRoot } = deps;
  let runtime: ChildRuntime | undefined;
  const effective = (): Settings => runtime?.effectiveSettings() ?? deps.settings;
  const store = new FileMailboxStore({
    mailboxRoot: join(dataRoot, "mailboxes"),
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
    kinds: KINDS,
    settings: effective,
    clock,
    logger,
  });
  const evidence = new FileEvidenceStore({
    root: join(dataRoot, "evidence"),
    settings: effective,
    clock,
    ids: deps.ids,
    logger,
    resultText: (ref) => {
      const found = resolveResultRef(store, identity.scopeId, ref);
      return found
        ? { text: found.record.text ?? "", createdAt: found.record.createdAt }
        : undefined;
    },
  });
  // The owner's FreeHand home, when it passed one through, supplies config.json (provider, model).
  let hookCommand: string | undefined;
  const policyLog = join(identity.child.mailbox, FREEHAND_HOME_DIR, POLICY_LOG_FILE);
  if (!policyIsOff(deps.args.policy)) {
    const hook = deps.policyHook;
    if (hook === undefined)
      throw new Error(
        "the command policy is on for this FreeHand child but the driver was not given the hook's program path. Action: report this as a pelegate bug; as a workaround set freehandPolicy: off in the agent definition.",
      );
    const real = deps.realCwd();
    hookCommand = policyHookCommand({
      nodePath: hook.nodePath,
      nodeArgs: hook.nodeArgs,
      mainPath: hook.mainPath,
      cwd: deps.cwd,
      allow: [deps.cwd, ...(real !== undefined ? [real] : []), ...hook.tmpdirs],
      ...(deps.env.HOME !== undefined ? { home: deps.env.HOME } : {}),
      log: policyLog,
      policy: deps.args.policy,
    });
  }
  const home = prepareFreehandHome(identity.child.mailbox, deps.env.FREEHAND_HOME, hookCommand);
  if (!home.configCopied)
    logger.warn(
      "freehand-child: no config.json was found in the owner's FREEHAND_HOME, so FreeHand starts with its defaults (a hosted provider that needs credentials). Action: set FREEHAND_HOME in the owner's environment to a directory holding config.json and make sure launch.envPassthrough lets it through, or configure the default provider.",
    );
  const calls = prepareFreehandCalls(identity.child.mailbox, (m) => logger.warn(m));
  const report = (activity: FreehandActivity) =>
    deps.writeStatus?.(programStatusSequence(activity));
  const guard = deps.startGuard?.(join(identity.child.mailbox, "freehand-guard.log"));
  const session = new FreehandChildSession({
    sessionId: deps.args.sessionId,
    launcher: guard ? guardedLauncher(deps.launcher, guard) : deps.launcher,
    command: deps.args.freehand,
    cwd: deps.cwd,
    env: freehandEnv(deps.env, home.dir, { dir: calls.dir, runId: identity.child.runId }),
    extraArgs: deps.args.extraArgs,
    ...(deps.args.instructions !== undefined ? { instructions: deps.args.instructions } : {}),
    clock,
    logger,
    onActivity: report,
    ...(deps.cliCommand !== undefined ? { cliCommand: deps.cliCommand } : {}),
    ...(hookCommand !== undefined ? { policyNote: createRefusalReader(policyLog) } : {}),
  });
  const rt = new ChildRuntime({
    clock,
    ids: deps.ids,
    logger,
    trace: { emit() {} },
    settings: deps.settings,
    identity,
    pelegateVersion: deps.pelegateVersion,
    store,
    evidence,
    hc: deps.hc,
    session,
    realCwd: deps.realCwd,
    ownTools: () => [...CALL_TOOLS],
  });
  runtime = rt;
  // The same ToolDefs the Claude child's MCP server serves, executed here for the shell's calls.
  const handlers: CallHandler[] = mcpTools({
    settings: deps.settings,
    currentSettings: effective,
    identity,
    clock,
    insideHc: identity.terminalId !== undefined,
    log: (m) => logger.warn(m),
    child: rt,
  })
    .filter((tool) => (CALL_TOOLS as readonly string[]).includes(tool.name))
    .map((tool) => ({ name: tool.name, call: (args) => tool.call(args) }));
  const callServer = new CallServer({
    queues: calls,
    runId: identity.child.runId,
    handlers,
    clock,
    logger,
  });
  callServer.open(); // before start(): the first request may run a command at once
  const abort = new AbortController();
  let closed: Promise<void> | undefined;
  const started = rt
    .start(abort.signal)
    .then((startup) => {
      if (startup.status === "failed")
        logger.error(`pelegate child did not start: ${startup.message} ${startup.action}`);
      else report(session.isIdle() ? "idle" : "working"); // the first request may already be running
      return startup;
    })
    .catch((error: unknown) => {
      if (!abort.signal.aborted)
        logger.error(
          `pelegate could not start this agent's runtime: ${error instanceof Error ? error.message : String(error)}. Ask the owner to stop this agent and start it again.`,
        );
      return undefined;
    });
  return {
    runtime: rt,
    session,
    started,
    interrupt: () => session.abort(),
    close() {
      closed ??= (async () => {
        abort.abort();
        callServer.close();
        await started;
        await rt.stop();
        session.dispose();
      })();
      return closed;
    },
  };
}

/**
 * Wires the process signals: SIGINT (the terminal's Ctrl-C) interrupts the running turn and never ends
 * the driver; SIGTERM and SIGHUP (hc ending the terminal) close it once and exit.
 */
export function watchFreehandSignals(o: {
  signals: Emitter;
  interrupt(): void;
  close(): Promise<void>;
  log(text: string): void;
  exit(code: number): void;
}): void {
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void o
      .close()
      .catch((error: unknown) =>
        o.log(
          `pelegate freehand-child: shutdown failed: ${error instanceof Error ? error.message : String(error)}. Action: none needed unless the owner reports this agent stuck; then stop and restart it.`,
        ),
      )
      .finally(() => o.exit(0));
  };
  o.signals.on("SIGINT", () => o.interrupt());
  for (const signal of ["SIGTERM", "SIGHUP"]) o.signals.on(signal, shutdown);
}
