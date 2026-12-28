// The one place that reads `process.env` for the owner-to-child launch contract (design section
// 4.3, amendment A5) and turns it into a `SelfIdentity`. Everything else receives the immutable
// `Env` record or the parsed identity.
//
// Decisions:
// - A child is recognised by any contract variable being present, not only `PELEGATE_CHILD`, so a
//   partly inherited contract fails loudly with the missing names instead of silently loading the
//   process as an owner (FM-51).
// - `HC_TERMINAL_ID` is never read here: whether it is trustworthy is the endpoint resolver's
//   decision (design section 4.1), which the root passes in as `terminalId`.
// - The depth parsed here is only what the process was *told*. The child runtime refuses to start
//   when it differs from the owner's bootstrap record (amendment R19).

import { join, resolve } from "node:path";
import { LABEL_PATTERN, UUID_PATTERN } from "../kinds/patterns.ts";
import type { ChildContract, Env, PelegateEnvName, SelfIdentity } from "../ports/runtime.ts";

const LABEL_RE = new RegExp(LABEL_PATTERN);
const UUID_RE = new RegExp(UUID_PATTERN);
const DEPTH_RE = /^(0|[1-9][0-9]*)$/;

/** Every variable of the child contract, in the order the owner writes them. */
export const CHILD_ENV_NAMES: readonly PelegateEnvName[] = [
  "PELEGATE_CHILD",
  "PELEGATE_MAILBOX",
  "PELEGATE_RUN_ID",
  "PELEGATE_OWNER_SESSION_ID",
  "PELEGATE_SCOPE",
  "PELEGATE_LABEL",
  "PELEGATE_DEPTH",
  "PELEGATE_DEFINITION",
  "PELEGATE_ALLOWED_DEFINITIONS",
];

/** The one variable allowed to be empty: a child that may not delegate has no allowed definitions. */
const OPTIONAL_EMPTY: PelegateEnvName = "PELEGATE_ALLOWED_DEFINITIONS";

/** A frozen copy of the process environment, so later mutation cannot change what services see. */
export function readProcessEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return Object.freeze({ ...source });
}

/** True when any variable of the child contract is set, even to an empty or invalid value. */
export function hasChildContract(env: Env): boolean {
  return CHILD_ENV_NAMES.some((name) => env[name] !== undefined);
}

/**
 * The tools the owner gated for approval (#235), from `PELEGATE_APPROVAL_TOOLS` (comma-separated).
 * Absent or empty: none, and the child behaves as without the feature. Read in the extension
 * factory, before the session starts, so the gate is armed before any tool can be called.
 */
// Pinned to services/launch.ts by the parity test in services/launch.test.ts ("approval tools: the contract env ...").
export const APPROVAL_TOOLS_ENV = "PELEGATE_APPROVAL_TOOLS";

export function approvalToolsFromEnv(env: Env): string[] {
  return (env[APPROVAL_TOOLS_ENV] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
}

// Pinned to services/launch.ts by the parity test in services/launch.test.ts ("extra tools: ...").
export const EXTRA_TOOLS_ENV = "PELEGATE_EXTRA_TOOLS";

/** The `piTools` the owner asked this child to have (#472), comma-separated; none when unset. */
export function extraToolsFromEnv(env: Env): string[] {
  return (env[EXTRA_TOOLS_ENV] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
}

/** The override for the root of pelegate's state (mailboxes, peers, evidence, locks). */
export const DATA_DIR_ENV = "PELEGATE_DATA_DIR";

/**
 * Root of pelegate's shared state: `PELEGATE_DATA_DIR` when set (a leading `~` expands to `home`; a
 * relative path resolves against `cwd`), else `<agentDir>/pelegate`, where every existing mailbox
 * lives. Definitions and settings are configuration and stay where their sources put them.
 */
export function resolveDataRoot(
  env: Env,
  agentDir: string,
  base: { home: string; cwd: string },
): string {
  const dir = env[DATA_DIR_ENV];
  if (dir === undefined || dir === "") return join(agentDir, "pelegate");
  if (dir === "~") return base.home;
  if (dir.startsWith("~/")) return join(base.home, dir.slice("~/".length));
  return resolve(base.cwd, dir);
}

/** What the root knows about this pi process and passes in; none of it comes from `PELEGATE_*`. */
export interface ChildIdentityInput {
  sessionId: string;
  sessionFile?: string;
  cwd: string;
  /** pi's agent directory. */
  agentDir: string;
  /** Root of pelegate's state (`resolveDataRoot`). */
  dataRoot: string;
  /** The endpoint resolver's trusted `HC_TERMINAL_ID`; absent when it was not trusted. */
  terminalId?: string;
}

export type ChildIdentityResult =
  | { ok: true; value: SelfIdentity & { role: "child"; child: ChildContract } }
  | { ok: false; error: { message: string; action: string } };

/**
 * Parses the contract into a child `SelfIdentity`. Every missing or invalid variable is named in
 * one error with the action to take, so a launch problem is fixed in one round.
 */
export function parseChildIdentity(env: Env, input: ChildIdentityInput): ChildIdentityResult {
  const problems: string[] = [];
  const text = (name: PelegateEnvName): string => {
    const value = env[name];
    if (value === undefined) {
      problems.push(`${name} is not set`);
      return "";
    }
    if (value.trim() === "" && name !== OPTIONAL_EMPTY) {
      problems.push(`${name} is empty`);
      return "";
    }
    return value;
  };

  const flag = text("PELEGATE_CHILD");
  if (flag !== "" && flag !== "1")
    problems.push(`PELEGATE_CHILD is ${JSON.stringify(flag)}, not 1`);

  const mailbox = text("PELEGATE_MAILBOX");
  if (mailbox !== "" && !mailbox.startsWith("/"))
    problems.push(`PELEGATE_MAILBOX ${JSON.stringify(mailbox)} is not an absolute path`);

  const runId = text("PELEGATE_RUN_ID");
  if (runId !== "" && !UUID_RE.test(runId))
    problems.push(`PELEGATE_RUN_ID ${JSON.stringify(runId)} is not a lowercase UUID`);

  const ownerSessionId = text("PELEGATE_OWNER_SESSION_ID");
  const scopeId = text("PELEGATE_SCOPE");

  const label = text("PELEGATE_LABEL");
  if (label !== "" && !LABEL_RE.test(label))
    problems.push(`PELEGATE_LABEL ${JSON.stringify(label)} does not match ${LABEL_PATTERN}`);

  const depthText = text("PELEGATE_DEPTH");
  let depth = 0;
  if (depthText !== "") {
    if (!DEPTH_RE.test(depthText))
      problems.push(`PELEGATE_DEPTH ${JSON.stringify(depthText)} is not a non-negative integer`);
    else if (!Number.isSafeInteger(Number(depthText)))
      problems.push(`PELEGATE_DEPTH ${JSON.stringify(depthText)} is too large`);
    else depth = Number(depthText);
  }

  const definition = text("PELEGATE_DEFINITION");
  const allowedDefinitions = text("PELEGATE_ALLOWED_DEFINITIONS")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");

  if (problems.length > 0)
    return {
      ok: false,
      error: {
        message: `The pelegate child contract in the environment is unusable: ${problems.join("; ")}.`,
        action:
          "Start this agent with delegate_agent or resume_agent (pi agents only) from its owner; do not set PELEGATE_* variables by hand or inherit them from another agent's shell.",
      },
    };

  return {
    ok: true,
    value: {
      role: "child",
      sessionId: input.sessionId,
      ...(input.sessionFile !== undefined ? { sessionFile: input.sessionFile } : {}),
      cwd: input.cwd,
      agentDir: input.agentDir,
      dataRoot: input.dataRoot,
      scopeId,
      depth,
      ...(input.terminalId !== undefined ? { terminalId: input.terminalId } : {}),
      child: { mailbox, runId, ownerSessionId, label, definition, allowedDefinitions },
    },
  };
}
