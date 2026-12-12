// The environment FreeHand runs with, and its isolated home (FreeHand docs/config.md: `FREEHAND_HOME`
// relocates sessions and configuration). Each child gets its own home inside its mailbox directory, so
// sessions never mix between children and the mailbox's removal removes them. Only `config.json` is
// copied from the owner's FreeHand home (the provider, model and hooks the owner set up); sessions and
// credentials files are not.

import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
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

/** Creates `<mailbox>/freehand-home` (0700) and copies `<templateHome>/config.json` into it when present. */
export function prepareFreehandHome(
  mailbox: string,
  templateHome: string | undefined,
): FreehandHome {
  const dir = join(mailbox, FREEHAND_HOME_DIR);
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  let configCopied = false;
  if (templateHome !== undefined && templateHome !== "") {
    const source = join(templateHome, "config.json");
    if (existsSync(source)) {
      copyFileSync(source, join(dir, "config.json"));
      chmodSync(join(dir, "config.json"), PRIVATE_FILE_MODE);
      configCopied = true;
    }
  }
  return { dir, configCopied };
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
