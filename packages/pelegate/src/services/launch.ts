// The pure builder behind `terminal.run` for a child (design section 4.3, amendments F1, F5, F6,
// R2, D3): argv, env and labels. No I/O: the owner-side facts it needs (the absolute pi path, the
// owner's environment) arrive as arguments.
//
// Decisions:
// - hc merges the core's own environment into every child, so with `launch.cleanEnv` the program
//   is wrapped as `env -S '-i NAME=${NAME} ...' <pi> ...`. The assignments name variables only:
//   `env -S` expands `${NAME}` from the environment `env` itself was started with, so the values
//   travel in `terminal.run`'s `env` parameter and never appear in argv, which `terminal.list`,
//   `ps` and failure records would show (a plain `env -i NAME=value` would put API keys there).
// - `env -i` also drops what hc itself puts in a terminal (HC_TERMINAL_ID, HC_TERMINAL_SOCKET, TERM,
//   ...), and the child needs those to prove its identity (design section 3 step 4). They are kept
//   with the same `${NAME}` expansion, taken from `launch.keepTerminalEnv`. This extends R2, which
//   only lists passthrough and contract variables.
// - A passthrough entry never overrides the contract, the pi variables or the hc terminal
//   variables, and never forwards another run's `PELEGATE_*` variables.
// - A base URL without its credential makes Claude Code send the user's Anthropic login to that
//   address. So the variables that choose its provider travel as one set. A pi child cannot have
//   them all under their own names, because pi would read a token meant for a gateway as its own
//   credential for Anthropic. Where one would be missing, the pi child also holds the whole set
//   under `PELEGATE_CARRY_*` names, which only the launch of a further child turns back.
// - Such a pi child loses `ANTHROPIC_BASE_URL` when a credential is among what it lacks: a
//   `claude` run from its shell would send the address something the top session does not, such as
//   the stored login. That holds with a key beside it too, which Claude Code may not use until it is
//   approved. When only settings such as a model name are lacking, it keeps the address, so that an
//   extension that reads it still sends a key where it did.

import type { HcLabels, HcRunParams, TerminalId } from "../ports/hc.ts";
import type { Env, PelegateEnvName } from "../ports/runtime.ts";
import type { Settings } from "../settings/schema.ts";
// TODO(#82): P3. The neutral launch imports the Claude Code launch code directly and branches on
// `harness`. Current behavior: both harnesses are built here; a launch strategy per harness would
// let the experimental one move out.
import {
  CHILD_HOOK_ENV,
  CLAUDE_ENV_ALWAYS,
  CLAUDE_ENV_CREDENTIALS,
  CLAUDE_ENV_PROVIDER,
  claudeArgs,
  HOST_IDENTITY_ENV,
  PROJECT_TRUSTED_ENV,
  type ClaudeRuntimePaths,
} from "../core/claude-launch.ts";
import { withLaunchMarker } from "../core/launch-args.ts";
import { agentLabels, type AgentLabelValues } from "./shared/hc-labels.ts";

// For the roots, which may not import core/.
export { PROJECT_TRUSTED_ENV };

/** The `env` executable that wraps a clean-environment launch. */
export const ENV_PROGRAM = "/usr/bin/env"; // pelegate-protocol: POSIX location of env(1)

/** Variables hc sets in every terminal (observed on hc 0.1.23, spike findings). */
const HC_ALWAYS_SET = ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "TERM"]; // pelegate-protocol: what hc puts in every terminal

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type LaunchSettings = Pick<Settings, "launch"> & Partial<Pick<Settings, "mailbox">>;

/** What the owner knows about the host: executables and directories, behind a port. */
export interface LaunchHost {
  /**
   * Absolute path of the executable `command` names (a bare name is searched on PATH), or
   * `undefined` when it is not found or not executable.
   */
  resolveCommand(command: string, signal?: AbortSignal): Promise<string | undefined>;
  /** What exists at an absolute path, after resolving links. */
  pathKind(path: string, signal?: AbortSignal): Promise<"file" | "directory" | "missing" | "other">;
  /**
   * Runs an executable to its end, with exactly `env`, and returns what it printed, or why it did
   * not succeed. Throws only when `signal` aborts.
   */
  runCommand(
    request: {
      file: string;
      args: readonly string[];
      cwd: string;
      env: Env;
      timeoutMs: number;
    },
    signal?: AbortSignal,
  ): Promise<{ ok: true; stdout: string } | { ok: false; reason: string }>;
  /**
   * The texts of the Claude Code settings files that apply in `cwd` with `env`, missing ones left
   * out; or the file that exists and cannot be read. Throws only when `signal` aborts.
   */
  readClaudeSettings(
    request: { cwd: string; env: Env },
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; files: { path: string; text: string }[] }
    | { ok: false; path: string; reason: string }
  >;
}

export type LaunchSession =
  /** A new session: `--session-id <id>`. */
  | { mode: "fresh"; sessionId: string }
  /** An existing session file, in its original cwd: `--session <file>` (design F6). */
  | { mode: "resume"; file: string };

export interface LaunchContract {
  mailbox: string;
  runId: string;
  ownerSessionId: string;
  scopeId: string;
  label: string;
  /** The child's depth. */
  depth: number;
  definition: string;
  allowedDefinitions: readonly string[];
  /**
   * Tools gated for the owner's approval (#235), as the definition lists them. Absent or empty: no
   * variable is set and the child behaves exactly as without the feature.
   */
  approvalTools?: readonly string[];
  /** The `piTools` of a pi child (#472), which it reports when it lacks one. */
  extraTools?: readonly string[];
}

export interface LaunchInput {
  settings: LaunchSettings;
  /** Absolute path of the executable of the child's harness (resolved by the caller): pi or claude. */
  piPath: string;
  /** Which program `piPath` is; absent means pi. */
  harness?: "pi" | "claude";
  /** Claude harness only: the node and `main.ts` paths its hooks and MCP server run. */
  claudeRuntime?: ClaudeRuntimePaths;
  /** Claude harness only: the child's `enabledPlugins` (services/claude-plugins.ts). */
  claudePlugins?: Readonly<Record<string, boolean>>;
  /**
   * Absolute path of the pi extension entry, passed to a pi child as `--extension`. Absent: the
   * flag is omitted and the child relies on pi's own configuration to load the extension.
   */
  extensionPath?: string;
  session: LaunchSession;
  /** The definition's contribution (`DefinitionCatalog.plan`). */
  definitionArgs: readonly string[];
  /** The owner's current model (`provider/id`), added as `--model` unless the plan chose one. */
  ownerModel?: string;
  /** The child's working directory; always passed (design 4.3). */
  cwd: string;
  /** Whether the owner trusts the project in `cwd`. A child never gets more than that. */
  projectTrusted: boolean;
  contract: LaunchContract;
  /** pi's agent directory, forwarded as PI_CODING_AGENT_DIR to pi children only (amendment S2). */
  agentDir: string;
  /** Root of pelegate's state, forwarded to every child as PELEGATE_DATA_DIR so both sides agree. */
  dataRoot: string;
  /** The owner's environment, filtered by `launch.envPassthrough`. */
  ownerEnv: Env;
  /** The owner's own terminal (HC_TERMINAL_ID), when it runs inside hc. */
  parentTerminalId?: TerminalId;
  /** `delegation.childrenOutliveOwner`. */
  outliveParent: boolean;
}

export interface LaunchBuild {
  params: HcRunParams;
  /** Cause-and-action notes, such as a passthrough name that is not a valid variable name. */
  warnings: string[];
}

/** `*` matches any run of characters; every other character matches itself. */
export function matchesEnvPattern(pattern: string, name: string): boolean {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`).test(name);
}

/** The variable that tells a child which tools are approval-gated; adapters/env-reader.ts reads it. */
// Pinned to adapters/env-reader.ts by the parity test in launch.test.ts ("approval tools: the contract env ...").
export const APPROVAL_TOOLS_ENV = "PELEGATE_APPROVAL_TOOLS";
/** adapters/host-identity.ts reads it; launch.test.ts keeps the two names in step. */
const HOST_ID_ENV = "PELEGATE_HOST_ID";

/** The variable that names a pi child's extra tools; adapters/env-reader.ts reads it. */
// Pinned to adapters/env-reader.ts by the parity test in launch.test.ts ("extra tools: ...").
export const EXTRA_TOOLS_ENV = "PELEGATE_EXTRA_TOOLS";

/**
 * pi-bg's host setting for processes that outlive a task (pi-bg 0.4.0; older releases ignore it).
 * Not a PELEGATE_* name: it must never mark a process as a child (adapters/env-reader.ts).
 */
const PI_BG_LEFTOVERS_ENV = "PI_BG_LEFTOVERS";

export function contractEnv(contract: LaunchContract): Record<PelegateEnvName, string> & {
  [APPROVAL_TOOLS_ENV]?: string;
  [EXTRA_TOOLS_ENV]?: string;
} {
  return {
    PELEGATE_CHILD: "1",
    PELEGATE_MAILBOX: contract.mailbox,
    PELEGATE_RUN_ID: contract.runId,
    PELEGATE_OWNER_SESSION_ID: contract.ownerSessionId,
    PELEGATE_SCOPE: contract.scopeId,
    PELEGATE_LABEL: contract.label,
    PELEGATE_DEPTH: String(contract.depth),
    PELEGATE_DEFINITION: contract.definition,
    PELEGATE_ALLOWED_DEFINITIONS: contract.allowedDefinitions.join(","),
    ...((contract.approvalTools?.length ?? 0) > 0
      ? { [APPROVAL_TOOLS_ENV]: contract.approvalTools!.join(",") }
      : {}),
    ...((contract.extraTools?.length ?? 0) > 0
      ? { [EXTRA_TOOLS_ENV]: contract.extraTools!.join(",") }
      : {}),
  };
}

/** The labels `terminal.run` writes atomically so recovery can find the terminal (A9, S1). */
export function launchLabels(contract: LaunchContract): HcLabels {
  const values: AgentLabelValues = {
    runId: contract.runId,
    ownerSessionId: contract.ownerSessionId,
    scopeId: contract.scopeId,
    label: contract.label,
  };
  return agentLabels(values);
}

function sessionArgs(session: LaunchSession): string[] {
  return session.mode === "fresh"
    ? ["--session-id", session.sessionId]
    : ["--session", session.file];
}

/** A provider variable put aside for the Claude Code children below a pi child. */
const CARRY_PREFIX = "PELEGATE_CARRY_"; // pelegate-protocol: between an owner and its child
/** What Claude Code authenticates with, apart from its stored login and cloud providers'. */
const CLAUDE_CREDENTIAL_NAMES = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "CLAUDE_CODE_OAUTH_TOKEN",
];
/** Tells a child that nobody above it may have dropped part of the provider set. */
const OWNER_CARRIES_ENV = "PELEGATE_OWNER_CARRIES_PROVIDER";

const isProviderName = (name: string): boolean =>
  VARIABLE_NAME.test(name) &&
  CLAUDE_ENV_PROVIDER.some((pattern) => matchesEnvPattern(pattern, name));

/** The owner's environment with a set its own owner put aside back under its own names. */
function withCarriedProvider(ownerEnv: Env): Env {
  // Outside a child the names are leftovers, such as in a shell started from one.
  if (ownerEnv.PELEGATE_CHILD !== "1") return ownerEnv;
  const carried = Object.entries(ownerEnv).flatMap(([name, value]) => {
    const real = name.startsWith(CARRY_PREFIX) ? name.slice(CARRY_PREFIX.length) : "";
    return value !== undefined && isProviderName(real) ? [[real, value] as const] : [];
  });
  if (carried.length === 0) return ownerEnv;
  // The set replaces whatever else holds one of its names, so that two set-ups never mix.
  const rest = Object.entries(ownerEnv).filter(([name]) => !isProviderName(name));
  return { ...Object.fromEntries(rest), ...Object.fromEntries(carried) };
}

/** A top-level session, or a child whose owners all handed the provider set on whole. */
const isWholeSource = (env: Env): boolean =>
  env.PELEGATE_CHILD !== "1" || env[OWNER_CARRIES_ENV] === "1";

/**
 * Why no Claude Code child can be started from this environment, if so: an earlier version of
 * pelegate started this process and handed it a base URL, but not the token that may go with it.
 */
export function claudeProviderProblem(
  ownerEnv: Env,
): { message: string; action: string } | undefined {
  if (isWholeSource(ownerEnv)) return undefined;
  const env = withCarriedProvider(ownerEnv);
  if (!env.ANTHROPIC_BASE_URL || env.ANTHROPIC_AUTH_TOKEN) return undefined;
  return {
    message:
      "this agent has ANTHROPIC_BASE_URL but no ANTHROPIC_AUTH_TOKEN, and an earlier version of pelegate started it, which may have left the token out. Claude Code would then send your Anthropic login to that address.",
    action:
      "Restart the top-level session so that every agent runs the same pelegate version, then start this agent again.",
  };
}

/**
 * The environment variables a child gets from the owner: the passthrough allowlist, then the pi
 * variables, then the contract (later entries win). Returns the record and notes.
 */
export function childEnv(
  input: Pick<LaunchInput, "settings" | "harness" | "ownerEnv" | "dataRoot" | "agentDir"> & {
    /** Absent for a command run for a child before it exists: it gets no launch contract. */
    contract?: LaunchContract;
  },
): { env: Record<string, string>; warnings: string[] } {
  const { launch } = input.settings;
  const warnings: string[] = [];
  const reserved = new Set(launch.keepTerminalEnv);
  const env: Record<string, string> = {};
  // A Claude child always keeps PATH and HOME (credentials, helpers) and its own credential names,
  // even when launch.envPassthrough was narrowed; the pi variables are meaningless to it.
  const claude = input.harness === "claude";
  const passthrough = claude
    ? [...launch.envPassthrough, ...CLAUDE_ENV_ALWAYS, ...CLAUDE_ENV_CREDENTIALS]
    : launch.envPassthrough;
  const ownerEnv = withCarriedProvider(input.ownerEnv);
  for (const [name, value] of Object.entries(ownerEnv)) {
    if (value === undefined) continue;
    if (!passthrough.some((pattern) => matchesEnvPattern(pattern, name))) continue;
    if (name.startsWith("PELEGATE_") || reserved.has(name) || name.startsWith("HC_")) continue;
    if (!VARIABLE_NAME.test(name)) {
      warnings.push(
        `Environment variable ${JSON.stringify(name)} matches launch.envPassthrough but is not a valid variable name, so it was not forwarded; rename it or narrow launch.envPassthrough.`,
      );
      continue;
    }
    env[name] = value;
  }
  if (!claude) {
    const set = Object.entries(ownerEnv).flatMap(([name, value]) =>
      value !== undefined && isProviderName(name) ? [[name, value] as const] : [],
    );
    if (set.some(([name]) => env[name] === undefined)) {
      for (const [name, value] of set) env[CARRY_PREFIX + name] = value;
      // An empty value is no credential, so lacking it changes nothing.
      if (CLAUDE_CREDENTIAL_NAMES.some((name) => ownerEnv[name] && env[name] === undefined))
        delete env.ANTHROPIC_BASE_URL;
    }
  }
  env.PELEGATE_DATA_DIR = input.dataRoot;
  // The one other PELEGATE_ variable a child takes from its owner: it runs on this host (terminal.run
  // goes to the connected core, over its local socket), so it must have the owner's identifier.
  const hostId = input.ownerEnv[HOST_ID_ENV];
  if (hostId !== undefined) env[HOST_ID_ENV] = hostId;
  // Without PELEGATE_HOST_ID the identifier is a file under it, so it is as little a choice.
  const stateHome = input.ownerEnv.XDG_STATE_HOME;
  if (stateHome !== undefined) env.XDG_STATE_HOME = stateHome;
  // Which Claude Code profile (account, permissions, hooks) the owner uses. A pi child runs no
  // Claude Code itself; it only carries the choice on to the Claude children it starts.
  const profile = input.ownerEnv.CLAUDE_CONFIG_DIR;
  if (profile !== undefined) env.CLAUDE_CONFIG_DIR = profile;
  if (!claude) {
    env.PI_CODING_AGENT_DIR = input.agentDir;
    env.PI_PROGRAM_STATUS = "1";
    env.PI_SUBAGENT_CHILD = "1";
  }
  if (input.contract) {
    Object.assign(env, contractEnv(input.contract));
    if (isWholeSource(input.ownerEnv)) env[OWNER_CARRIES_ENV] = "1";
  }
  if (claude && input.contract) {
    env[CHILD_HOOK_ENV.turnHooks] = "1";
    const { mailbox } = input.settings;
    if (mailbox !== undefined)
      env[CHILD_HOOK_ENV.watchBackstop] = String(mailbox.watchFallbackPollMaxMs);
  }
  // The user's own value wins, whatever launch.envPassthrough says; a Claude child, which runs no
  // pi-bg, only carries it on to the children it delegates.
  const leftovers = input.ownerEnv[PI_BG_LEFTOVERS_ENV] || (claude ? undefined : "stop");
  if (leftovers !== undefined) env[PI_BG_LEFTOVERS_ENV] = leftovers;
  return { env, warnings };
}

export function buildLaunch(input: LaunchInput): LaunchBuild {
  const { launch } = input.settings;
  const { env, warnings } = childEnv(input);
  const modelFromPlan = input.definitionArgs.includes("--model");
  let piArgs: string[];
  if (input.harness === "claude") {
    env[PROJECT_TRUSTED_ENV] = input.projectTrusted ? "1" : "0";
    if (input.session.mode !== "fresh" || !input.claudeRuntime || !input.claudePlugins)
      throw new Error(
        "A Claude child launches fresh with the node and main.ts paths and its plugin choice; resume of Claude children is not supported (TODO(#67)). This is an internal error: report it.",
      );
    piArgs = claudeArgs({
      pins: {
        ...contractEnv(input.contract),
        PELEGATE_DATA_DIR: input.dataRoot,
        PI_CODING_AGENT_DIR: input.agentDir,
        [PROJECT_TRUSTED_ENV]: input.projectTrusted ? "1" : "0",
        // Also left in the environment, for a registration that is not this launch's.
        ...Object.fromEntries(
          [...HOST_IDENTITY_ENV, ...Object.values(CHILD_HOOK_ENV)].flatMap((name) =>
            env[name] === undefined ? [] : [[name, env[name]]],
          ),
        ),
      },
      sessionId: input.session.sessionId,
      name: input.contract.label,
      paths: input.claudeRuntime,
      enabledPlugins: input.claudePlugins,
      ...(input.ownerModel === undefined ? {} : { ownerModel: input.ownerModel }),
      definitionArgs: input.definitionArgs,
      allowedDefinitions: input.contract.allowedDefinitions,
      extraArgs: launch.extraArgs,
    });
  } else {
    // The launch marker comes last (#367): the child turns it into its first request.
    piArgs = withLaunchMarker([
      ...(input.extensionPath === undefined ? [] : ["--extension", input.extensionPath]),
      ...sessionArgs(input.session),
      // The label as the session name, so the child's terminal title shows it (#470).
      "--name",
      input.contract.label,
      // Trust is the owner's answer. `--no-approve` starts without the project's files and
      // without asking, so launch.approveProject only decides about a trusted project.
      ...(input.projectTrusted ? (launch.approveProject ? ["--approve"] : []) : ["--no-approve"]),
      ...(modelFromPlan || input.ownerModel === undefined ? [] : ["--model", input.ownerModel]),
      ...input.definitionArgs,
      ...launch.extraArgs,
    ]);
  }
  let argv: string[];
  if (launch.cleanEnv) {
    // A kept name hc is not known to set is passed only when the owner has it too: env -S would
    // otherwise create it empty instead of leaving it absent.
    const kept = launch.keepTerminalEnv.filter(
      (name) =>
        VARIABLE_NAME.test(name) &&
        (HC_ALWAYS_SET.includes(name) || input.ownerEnv[name] !== undefined),
    );
    const names = [...kept, ...Object.keys(env)];
    // `${NAME}` is expanded by env(1) from its own starting environment (values stay out of argv).
    const assignments = names.map((name) => `${name}=\${${name}}`).join(" ");
    argv = [ENV_PROGRAM, "-S", `-i ${assignments}`, input.piPath, ...piArgs];
  } else {
    argv = [input.piPath, ...piArgs];
  }
  return {
    params: {
      argv,
      cwd: input.cwd,
      env,
      labels: launchLabels(input.contract),
      ...(input.parentTerminalId === undefined ? {} : { parent: input.parentTerminalId }),
      outlive_parent: input.outliveParent,
      no_notify: true,
    },
    warnings,
  };
}
