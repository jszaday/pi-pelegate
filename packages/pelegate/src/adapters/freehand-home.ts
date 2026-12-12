// The environment FreeHand runs with, and its isolated home (FreeHand docs/config.md: `FREEHAND_HOME`
// relocates sessions and configuration). Each child gets its own home inside its mailbox directory, so
// sessions never mix between children and the mailbox's removal removes them. Only `config.json` is
// copied from the owner's FreeHand home (the provider, model and hooks the owner set up); sessions and
// credentials files are not.

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Env } from "../ports/runtime.ts";
import { CALLS_DIR_ENV, CALLS_RUN_ENV } from "./freehand-calls.ts";

const PRIVATE_FILE_MODE = 0o600; // pelegate-protocol: owner-only file mode
const PRIVATE_DIR_MODE = 0o700; // pelegate-protocol: owner-only directory mode

/** The directory name inside the child's mailbox. */
export const FREEHAND_HOME_DIR = "freehand-home";

export interface FreehandHome {
  dir: string;
  /** True when a template `config.json` was copied. */
  configCopied: boolean;
}

const POLICY_HOOK_TIMEOUT_S = 10; // pelegate-protocol: FreeHand's pre_bash hook timeout (default 15, at most 120); the policy hook is a node start

/**
 * Adds `command` to the `hooks.pre_bash` list of a FreeHand config, keeping the owner's own entries
 * (a string, an object or a list, as FreeHand reads them) and every other key. Ours runs first, so a
 * refused command never reaches the owner's hooks.
 */
export function withPreBashHook(
  config: Record<string, unknown>,
  command: string,
): Record<string, unknown> {
  const hooks =
    config.hooks !== null && typeof config.hooks === "object" && !Array.isArray(config.hooks)
      ? (config.hooks as Record<string, unknown>)
      : {};
  const existing = hooks.pre_bash;
  const list = Array.isArray(existing) ? existing : existing === undefined ? [] : [existing];
  return {
    ...config,
    hooks: { ...hooks, pre_bash: [{ command, timeout_s: POLICY_HOOK_TIMEOUT_S }, ...list] },
  };
}

/**
 * Creates `<mailbox>/freehand-home` (0700) and copies `<templateHome>/config.json` into it when present.
 * With `preBashHook` the config is rewritten to include that hook (created when there is no template);
 * a template that is not a JSON object then throws, because the policy could not be installed.
 */
export function prepareFreehandHome(
  mailbox: string,
  templateHome: string | undefined,
  preBashHook?: string,
): FreehandHome {
  const dir = join(mailbox, FREEHAND_HOME_DIR);
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  let configCopied = false;
  if (templateHome !== undefined && templateHome !== "") {
    const source = join(templateHome, "config.json");
    if (existsSync(source)) {
      if (preBashHook === undefined) copyFileSync(source, join(dir, "config.json"));
      else
        writeConfig(join(dir, "config.json"), withPreBashHook(readTemplate(source), preBashHook));
      chmodSync(join(dir, "config.json"), PRIVATE_FILE_MODE);
      configCopied = true;
    }
  }
  if (!configCopied && preBashHook !== undefined) {
    writeConfig(join(dir, "config.json"), withPreBashHook({}, preBashHook));
    chmodSync(join(dir, "config.json"), PRIVATE_FILE_MODE);
  }
  return { dir, configCopied };
}

const JSON_INDENT = 2; // pelegate-protocol: indentation of the config.json the driver writes

function writeConfig(path: string, config: Record<string, unknown>): void {
  writeFileSync(path, `${JSON.stringify(config, null, JSON_INDENT)}\n`, {
    mode: PRIVATE_FILE_MODE,
  });
}

function readTemplate(source: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(source, "utf8"));
  } catch (error) {
    throw new Error(
      `the FreeHand config ${source} cannot be read as JSON (${error instanceof Error ? error.message : String(error)}), so the command policy hook cannot be added to it. Action: fix the file, or set freehandPolicy: off in the agent definition to run without the policy.`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(
      `the FreeHand config ${source} is not a JSON object, so the command policy hook cannot be added to it. Action: make it an object, or set freehandPolicy: off in the agent definition to run without the policy.`,
    );
  return parsed as Record<string, unknown>;
}

/** Variables that tie a process to pelegate or to the hc terminal; FreeHand's shell commands do not get them. */
const HIDDEN_FROM_FREEHAND = /^(PELEGATE_|HC_)/;

/**
 * The environment of the `freehand` process: the driver's own, minus pelegate's contract and hc's
 * terminal variables (a command the model runs must not look like a pelegate child or reach the hc
 * core), with `FREEHAND_HOME` pointing at the child's isolated home. `calls`, when given, adds back
 * the only two pelegate names a command may use: the call queue directory and the run id the
 * driver checks (see freehand-calls.ts); neither identifies the mailbox, the owner or the terminal.
 */
export function freehandEnv(
  env: Env,
  home: string,
  calls?: { dir: string; runId: string },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || HIDDEN_FROM_FREEHAND.test(name)) continue;
    out[name] = value;
  }
  out.FREEHAND_HOME = home;
  if (calls) {
    out[CALLS_DIR_ENV] = calls.dir;
    out[CALLS_RUN_ENV] = calls.runId;
  }
  return out;
}
