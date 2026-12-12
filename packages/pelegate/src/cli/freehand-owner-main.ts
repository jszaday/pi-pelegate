// The composition of `pelegate freehand` (docs/cli.md, "FreeHand as an owner (experimental)"): an
// interactive FreeHand session that is an owner of delegated agents and a peer. main.ts, the only
// file that reads `process.env`, builds the real dependencies and calls in here, so the whole flow
// runs against a fake FreeHand server in tests.
//
// What runs, in one process: the owner runtime (the same `OwnerSide` as the Claude owner's, hosted by
// `hostOwnerSide`) over a FreeHand notifier; FreeHand's web server, started and owned by this
// process; a server for the owner tools on a Unix socket, which the model reaches with
// `pelegate tool` from FreeHand's bash; and a line-mode terminal client of the session. A notice
// (a child's result, a peer message) is POSTed to the session's message endpoint and marked
// delivered only after the 2xx (adapters/freehand-owner-notifier.ts). Nothing is ever typed into a
// terminal: the last hop uses FreeHand's own input API, on loopback, with the token this process
// created.
//
// Startup order, each step undone in reverse on a failure or at quit: owner state and lock, the
// `pelegate` shim, the owner services (built, not started), the tool server, FreeHand's server, the
// session (trust asked here), then the services start. A failure at any step names the cause and the
// action and exits non-zero.

import { existsSync } from "node:fs";
import { applyInstructions } from "../adapters/freehand-owner-instructions.ts";
import {
  FreehandOwnerNotifier,
  parseOutbox,
  type OutboxRecord,
} from "../adapters/freehand-owner-notifier.ts";
import {
  startFreehandServer,
  type FreehandServer,
  type FreehandServerSpawn,
} from "../adapters/freehand-owner-server.ts";
import { writeShim } from "../adapters/freehand-owner-shim.ts";
import { openOwnerState } from "../adapters/freehand-owner-state.ts";
import { EventView, plain } from "../adapters/freehand-owner-view.ts";
import {
  FreehandWebClient,
  FreehandWebError,
  HTTP_NOT_FOUND,
  type FreehandWebClientOptions,
} from "../adapters/freehand-web-client.ts";
import { FileQueue } from "../adapters/claude-queue.ts";
import type { HcBackend } from "../ports/hc.ts";
import type { Clock, Env, IdGen, Logger, SelfIdentity } from "../ports/runtime.ts";
import type { StartToolServer, ToolServer } from "../ports/tool-server.ts";
import { runSteps, buildStores, errorText, type OwnerSideDeps } from "../runtime/owner-side.ts";
import type { Settings } from "../settings/schema.ts";
import { matchesEnvPattern } from "../services/launch.ts";
import { PeerServiceImpl } from "../services/peers.ts";
import { FilePeerInboxCollector } from "../store/peer-gc.ts";
import { join } from "node:path";
import { hostOwnerSide } from "./owner-main.ts";
import { EXIT_OK, EXIT_SERVICE, EXIT_USAGE } from "./run.ts";

export interface FreehandOwnerArgs {
  /** `--trust`: the user's answer for a folder FreeHand has not decided about. */
  trust: boolean;
  writeInstructions: boolean;
  removeInstructions: boolean;
}

export type OwnerSignal = "SIGINT" | "SIGTERM" | "SIGHUP";

export interface SignalSource {
  on(signal: OwnerSignal, listener: () => void): unknown;
  off(signal: OwnerSignal, listener: () => void): unknown;
}

export interface FreehandOwnerIo {
  /** Text for the user (the client's screen). */
  out(text: string): void;
  /** Notes, alerts and failures. */
  err(text: string): void;
  /** One answer to a question on the terminal; undefined at end of input. */
  ask(question: string): Promise<string | undefined>;
  /** What the user types, one line each; ends at end of input. */
  lines(): AsyncIterable<string>;
  /** Whether stdin is a terminal a person types at (else trust must come from `--trust`). */
  interactive: boolean;
}

export interface FreehandOwnerDeps extends OwnerSideDeps {
  args: FreehandOwnerArgs;
  /** The launcher's own environment, from which FreeHand's is built explicitly. */
  env: Env;
  /** `$FREEHAND_HOME`, resolved (the default is `~/.freehand`). */
  freehandHome: string;
  cwd: string;
  agentDir: string;
  dataRoot: string;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  settings: Settings;
  hc: HcBackend;
  /** The hc terminal this process runs in; peers and delegation need one. */
  terminalId?: string;
  /** Display name as a peer. */
  peerName: string;
  pelegateVersion: string;
  bundledAgentsDir: string;
  /** Node and its flags, and this build's `main.ts`: the `pelegate` shim runs them. */
  nodePath: string;
  nodeArgs: readonly string[];
  mainPath: string;
  startToolServer: StartToolServer;
  /** For tests: replaces the real FreeHand server start. */
  startServer?: (input: FreehandServerSpawn) => Promise<FreehandServer>;
  /** For tests: the fetch the web client uses. */
  fetch?: FreehandWebClientOptions["fetch"];
  io: FreehandOwnerIo;
  signals: SignalSource;
}

/** The parts that are started, in the order they are stopped (at the quit and after a failed start). */
const SHUTDOWN_ORDER = [
  "client",
  "signals",
  "notifier",
  "tools",
  "owner",
  "server",
  "state",
] as const;
type Part = (typeof SHUTDOWN_ORDER)[number];

/** Names `FreeHand` keeps from the launcher's environment beyond `launch.envPassthrough`. */
const ENV_ALWAYS = ["PATH", "HOME"];
/** How much of FreeHand's last stderr a crash message shows. */
const TAIL_CHARS = 300; // pelegate-protocol: bounds the text of one failure message
const BACKOFF_FACTOR = 2; // pelegate-protocol: the reconnect delay doubles up to its maximum

/**
 * The environment of the FreeHand process, built explicitly: the passthrough names (as for
 * delegated children, so provider keys reach it) minus pelegate's and hc's own variables, then
 * `FREEHAND_HOME`, `PI_CODING_AGENT_DIR` and `PELEGATE_DATA_DIR` set from what the launcher resolved
 * (never left to be inherited, so a lost variable cannot send a session to the real agent
 * directory), the tool socket's two variables, and the shim directory first on the PATH.
 */
export function freehandProcessEnv(input: {
  env: Env;
  passthrough: readonly string[];
  freehandHome: string;
  agentDir: string;
  dataRoot: string;
  toolEnv: Readonly<Record<string, string>>;
  shimDir: string;
}): Record<string, string> {
  const out: Record<string, string> = {};
  const names = [...input.passthrough, ...ENV_ALWAYS];
  for (const [name, value] of Object.entries(input.env)) {
    if (value === undefined || name.startsWith("PELEGATE_") || name.startsWith("HC_")) continue;
    if (names.some((pattern) => matchesEnvPattern(pattern, name))) out[name] = value;
  }
  out.FREEHAND_HOME = input.freehandHome;
  out.PI_CODING_AGENT_DIR = input.agentDir;
  out.PELEGATE_DATA_DIR = input.dataRoot;
  Object.assign(out, input.toolEnv);
  out.PATH = [input.shimDir, ...(out.PATH === undefined || out.PATH === "" ? [] : [out.PATH])].join(
    ":",
  );
  return out;
}

const fail = (deps: FreehandOwnerDeps, message: string): number => {
  deps.io.err(`pelegate freehand: ${message}`);
  return EXIT_USAGE;
};

/** Runs the launcher until the user quits or FreeHand's server ends; returns the exit code. */
export async function runFreehandOwner(deps: FreehandOwnerDeps): Promise<number> {
  const { io, settings, logger, clock } = deps;
  const { launch } = settings;

  if (deps.args.removeInstructions) {
    try {
      const result = applyInstructions(deps.freehandHome, "remove");
      io.err(
        result === "removed"
          ? "pelegate freehand: removed the pelegate block from FreeHand's AGENTS.md."
          : "pelegate freehand: FreeHand's AGENTS.md has no pelegate block; nothing changed.",
      );
      return EXIT_OK;
    } catch (error) {
      return fail(deps, errorText(error));
    }
  }
  if (deps.args.writeInstructions) {
    try {
      const result = applyInstructions(deps.freehandHome, "write");
      io.err(
        `pelegate freehand: ${result === "written" ? "wrote" : "kept (already current)"} the pelegate block in FreeHand's AGENTS.md; FreeHand reads it at the start of each session.`,
      );
    } catch (error) {
      return fail(deps, errorText(error));
    }
  }

  // Undone by a failure while starting and by the quit alike, in this order: the terminal client,
  // the signal listeners, the notifier (no more posts), the tool server, the owner runtime, then
  // FreeHand's server, then the owner state's lock.
  const undo: (readonly [Part, string, () => unknown])[] = [];
  const unwind = () =>
    runSteps(
      logger,
      undo
        .splice(0)
        .sort((a, b) => SHUTDOWN_ORDER.indexOf(a[0]) - SHUTDOWN_ORDER.indexOf(b[0]))
        .map(([, name, step]) => [name, step] as const),
    );
  const abort = (message: string): Promise<number> => unwind().then(() => fail(deps, message));

  let state: ReturnType<typeof openOwnerState>;
  try {
    state = openOwnerState({
      dataRoot: deps.dataRoot,
      freehandHome: deps.freehandHome,
      cwd: deps.cwd,
      newOwnerId: () => `fho-${deps.ids.uuid()}`,
    });
  } catch (error) {
    return fail(deps, errorText(error));
  }
  undo.push(["state", "release the owner state", () => state.release()]);
  const ownerId = state.state.ownerId;

  let shimDir: string;
  try {
    shimDir = writeShim(state.dir, {
      nodePath: deps.nodePath,
      nodeArgs: deps.nodeArgs,
      mainPath: deps.mainPath,
    });
  } catch (error) {
    return abort(errorText(error));
  }

  const identity: SelfIdentity = {
    role: "owner",
    sessionId: ownerId,
    cwd: deps.cwd,
    agentDir: deps.agentDir,
    dataRoot: deps.dataRoot,
    scopeId: ownerId,
    depth: 0,
    ...(deps.terminalId !== undefined ? { terminalId: deps.terminalId } : {}),
  };
  const alert = (text: string, level: "info" | "warning" | "error") => io.err(`[${level}] ${text}`);

  // The client exists once FreeHand's server does; the notifier posts through it.
  let client: FreehandWebClient | undefined;
  let sessionId = "";
  const post = (text: string) => {
    if (client === undefined) throw new Error("the FreeHand session is not ready yet");
    return client.postMessage(sessionId, text, "steer");
  };

  let finish: (code: number) => void = () => {};
  const done = new Promise<number>((resolve) => {
    finish = resolve;
  });
  let stopping = false;
  const stop = (code: number, message?: string) => {
    if (stopping) return;
    stopping = true;
    if (message !== undefined) io.err(`pelegate freehand: ${message}`);
    finish(code);
  };

  let outbox: FileQueue<OutboxRecord>;
  let notifier: FreehandOwnerNotifier;
  let owner: ReturnType<typeof hostOwnerSide>;
  try {
    outbox = new FileQueue({
      directory: join(state.dir, "outbox"),
      parse: (raw) => parseOutbox(raw),
      anchor: state.dir,
      warn: (m) => logger.warn(m),
    });
    notifier = new FreehandOwnerNotifier({
      post,
      outbox,
      clock,
      logger,
      alert,
      retryMinMs: launch.freehandOwnerRetryMinMs,
      retryMaxMs: Math.max(launch.freehandOwnerRetryMaxMs, launch.freehandOwnerRetryMinMs),
      onFatal: (error) =>
        stop(
          EXIT_SERVICE,
          `${error.message} The launcher stops; undelivered notices stay in their mailboxes and are delivered by the next \`pelegate freehand\` start.`,
        ),
    });
    const stores = buildStores({
      dataRoot: deps.dataRoot,
      agentDir: deps.agentDir,
      scopeId: ownerId,
      settings: () => settings,
      clock,
      ids: deps.ids,
      logger,
    });
    const peers = new PeerServiceImpl({
      clock,
      ids: deps.ids,
      logger,
      trace: { emit() {} },
      settings,
      identity,
      pelegateVersion: deps.pelegateVersion,
      hc: deps.hc,
      store: stores.store,
      // A peer message is durable before the peer service marks it processed (the notifier's outbox).
      notifier: notifier.durable(),
      collector: new FilePeerInboxCollector({
        peersRoot: join(deps.dataRoot, "peers"),
        dataRoot: deps.dataRoot,
        store: stores.store,
        settings: () => settings,
      }),
      sessionName: () => deps.peerName,
    });
    owner = hostOwnerSide({
      env: deps.env,
      ...(deps.extensionPath === undefined ? {} : { extensionPath: deps.extensionPath }),
      claudeMainPath: deps.mainPath,
      host: deps.host,
      agentDir: deps.agentDir,
      cwd: deps.cwd,
      clock,
      ids: deps.ids,
      logger,
      pelegateVersion: deps.pelegateVersion,
      settings,
      identity,
      hc: deps.hc,
      bundledAgentsDir: deps.bundledAgentsDir,
      projectTrusted: false,
      alert,
      stores,
      notifier,
      peerService: peers,
      startFailedAction:
        "Check that herdr-core is running (`hc server status`), then start `pelegate freehand` again.",
    });
  } catch (error) {
    return abort(errorText(error));
  }
  undo.push(["owner", "stop the owner runtime", () => owner.close()]);
  undo.push(["notifier", "stop delivering notices", () => notifier.close()]);

  let tools: ToolServer;
  try {
    tools = await deps.startToolServer({
      dataRoot: deps.dataRoot,
      sessionId: ownerId,
      tools: owner.tools,
    });
  } catch (error) {
    return abort(
      `the owner tools cannot be served to FreeHand's shell: ${errorText(error)} Action: check that the data root (${deps.dataRoot}) is writable and its path is short enough for a Unix socket, then start again.`,
    );
  }
  undo.push([
    "tools",
    "stop the tool server",
    async () => {
      await tools.close();
      if (existsSync(tools.socketPath))
        logger.error(
          `the tool socket ${tools.socketPath} is still there after the server closed; remove it by hand`,
        );
    },
  ]);

  let server: FreehandServer;
  try {
    server = await (deps.startServer ?? startFreehandServer)({
      command: launch.freehandCommand,
      args: ["web", "--json", "--no-open"],
      cwd: deps.cwd,
      env: freehandProcessEnv({
        env: deps.env,
        passthrough: launch.envPassthrough,
        freehandHome: deps.freehandHome,
        agentDir: deps.agentDir,
        dataRoot: deps.dataRoot,
        toolEnv: tools.env,
        shimDir,
      }),
      startTimeoutMs: launch.freehandOwnerStartTimeoutMs,
    });
  } catch (error) {
    return abort(errorText(error));
  }
  undo.push([
    "server",
    "stop FreeHand's server",
    async () => {
      await server.stop(settings.runtime.shutdownTimeoutMs);
      if (!server.hasExited())
        logger.error("FreeHand's server is still running after it was stopped; end it by hand");
    },
  ]);
  void server.exited.then(({ code, signal, stderrTail }) => {
    if (stopping) return;
    const tail = stderrTail.trim();
    stop(
      EXIT_SERVICE,
      `FreeHand's server ended unexpectedly (${signal ?? `exit code ${code}`})${tail === "" ? "" : `: ${plain(tail).slice(-TAIL_CHARS)}`}. pelegate does not restart it. Action: start \`pelegate freehand\` again; it resumes this conversation, and the agents and queued notices of this owner are kept.`,
    );
  });

  try {
    client = new FreehandWebClient({
      ...server.address,
      requestTimeoutMs: launch.freehandOwnerRequestTimeoutMs,
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    });
  } catch (error) {
    return abort(errorText(error));
  }
  const web = client;

  try {
    sessionId = await openSession(deps, web, state);
  } catch (error) {
    return abort(errorText(error));
  }

  if (deps.terminalId === undefined)
    io.err(
      "pelegate freehand: note: this terminal is not inside herdr-core (hc), so delegating agents and peer messages are unavailable. Action: run `pelegate freehand` in an hc terminal.",
    );
  notifier.resume();
  void owner.start();

  // Signals: Ctrl-C interrupts the running turn, a second one quits; TERM and HUP quit.
  const view = new EventView();
  let interrupts = 0;
  const onInt = () => {
    interrupts += 1;
    if (interrupts > 1) return stop(EXIT_OK);
    io.out("\n[interrupting the turn; press Ctrl-C again, or type /quit, to exit]\n");
    void web
      .interrupt(sessionId)
      .catch((error: unknown) => io.err(`pelegate freehand: ${errorText(error)}`));
  };
  const onTerm = () => stop(EXIT_OK);
  deps.signals.on("SIGINT", onInt);
  deps.signals.on("SIGTERM", onTerm);
  deps.signals.on("SIGHUP", onTerm);
  undo.push([
    "signals",
    "stop listening for signals",
    () => {
      deps.signals.off("SIGINT", onInt);
      deps.signals.off("SIGTERM", onTerm);
      deps.signals.off("SIGHUP", onTerm);
    },
  ]);

  const watching = new AbortController();
  undo.push(["client", "stop the terminal client", () => watching.abort()]);
  void watchEvents(deps, web, sessionId, view, watching.signal, server, (error) =>
    stop(EXIT_SERVICE, `${errorText(error)}`),
  );
  void readInput(
    deps,
    web,
    sessionId,
    () => (interrupts = 0),
    watching.signal,
    () => stop(EXIT_OK),
  );

  io.out(
    `pelegate freehand: session ready in ${deps.cwd} (owner ${ownerId}). Type a message; /quit or Ctrl-D exits, Ctrl-C interrupts.\n`,
  );
  const code = await done;
  await unwind();
  return code;
}

/** Resumes the saved FreeHand session, or creates one (asking about trust first when FreeHand does). */
async function openSession(
  deps: FreehandOwnerDeps,
  web: FreehandWebClient,
  state: ReturnType<typeof openOwnerState>,
): Promise<string> {
  const saved = state.state.freehandSession;
  if (saved !== undefined) {
    const probe = new AbortController();
    try {
      const stream = await web.events(saved, { signal: probe.signal });
      await stream.return(undefined);
      probe.abort();
      return saved;
    } catch (error) {
      probe.abort();
      if (!(error instanceof FreehandWebError) || error.status !== HTTP_NOT_FOUND) throw error;
      deps.io.err(
        "pelegate freehand: the saved FreeHand conversation no longer exists; starting a new one. The owner identity, its agents and queued notices are kept.",
      );
    }
  }
  let id: string;
  try {
    id = await web.createSession(deps.cwd);
  } catch (error) {
    if (!(error instanceof FreehandWebError) || error.code !== "needs_trust") throw error;
    const trust = await askTrust(deps);
    try {
      await web.setTrust(deps.cwd, trust);
    } catch (trustError) {
      throw new Error(
        `${errorText(trustError)} Action: trust the folder in FreeHand's own settings, then start again.`,
      );
    }
    if (!trust)
      deps.io.err(
        "pelegate freehand: continuing with the folder untrusted: FreeHand ignores its AGENTS.md and skills (FreeHand remembers this answer; change it in FreeHand's settings).",
      );
    id = await web.createSession(deps.cwd);
  }
  state.saveSession(id);
  return id;
}

async function askTrust(deps: FreehandOwnerDeps): Promise<boolean> {
  if (deps.args.trust) return true;
  if (!deps.io.interactive) {
    deps.io.err(
      "pelegate freehand: FreeHand has not decided whether to trust this folder and there is no terminal to ask on, so it is treated as untrusted. Action: pass --trust to trust it.",
    );
    return false;
  }
  const answer = await deps.io.ask(
    `Trust the files in ${deps.cwd}? FreeHand then loads its AGENTS.md and skills. [y/N] `,
  );
  return answer !== undefined && /^\s*y(es)?\s*$/i.test(answer);
}

/** The event stream: reconnects with backoff, ends on a stop, a rejected token or a vanished session. */
async function watchEvents(
  deps: FreehandOwnerDeps,
  web: FreehandWebClient,
  sessionId: string,
  view: EventView,
  signal: AbortSignal,
  server: FreehandServer,
  onFatal: (error: unknown) => void,
): Promise<void> {
  const { launch } = deps.settings;
  const max = Math.max(launch.freehandOwnerRetryMaxMs, launch.freehandOwnerRetryMinMs);
  let delay = launch.freehandOwnerRetryMinMs;
  let after: number | undefined;
  let lost = false;
  while (!signal.aborted) {
    try {
      const stream = await web.events(sessionId, {
        signal,
        ...(after === undefined ? {} : { after }),
      });
      if (lost) deps.io.out("\n[reconnected to FreeHand]\n");
      lost = false;
      delay = launch.freehandOwnerRetryMinMs;
      for await (const event of stream) {
        if (typeof event.seq === "number") after = event.seq;
        const text = view.render(event);
        if (text !== "") deps.io.out(text);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof FreehandWebError && !error.retryable) return onFatal(error);
    }
    if (signal.aborted || server.hasExited()) return; // an ended server is reported by its own watcher
    if (!lost) {
      lost = true;
      deps.io.out(
        "\n[the connection to FreeHand's server was lost; reconnecting. If this lasts, FreeHand's server is probably gone and pelegate will say so]\n",
      );
    }
    try {
      await deps.clock.sleep(delay, signal);
    } catch {
      return;
    }
    delay = Math.min(delay * BACKOFF_FACTOR, max);
  }
}

/** Each typed line is a message to the session; `/quit` and end of input quit. */
async function readInput(
  deps: FreehandOwnerDeps,
  web: FreehandWebClient,
  sessionId: string,
  typed: () => void,
  signal: AbortSignal,
  quit: () => void,
): Promise<void> {
  for await (const raw of deps.io.lines()) {
    if (signal.aborted) return;
    const line = raw.trim();
    if (line === "") continue;
    typed();
    if (line === "/quit") return quit();
    try {
      const result = await web.postMessage(sessionId, line, "steer");
      if (result === "queued")
        deps.io.out("  [queued: the model is mid-turn and reads it at its next step]\n");
    } catch (error) {
      deps.io.err(
        `pelegate freehand: your message was not sent: ${errorText(error)} Action: type it again once the cause is fixed.`,
      );
    }
  }
  quit();
}
