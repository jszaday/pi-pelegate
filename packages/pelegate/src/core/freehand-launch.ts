// Pure pieces of launching a FreeHand child (docs/cli.md, "FreeHand as a delegated child"): the
// program is pelegate's own CLI running the driver (`main.ts freehand-child`), which in turn runs the
// `freehand` executable once per turn. No I/O.

import type { ClaudeRuntimePaths } from "./claude-launch.ts";

/** The internal CLI command that runs the driver (kept out of the public command table). */
export const FREEHAND_DRIVER_COMMAND = "freehand-child";

/**
 * Names a FreeHand child keeps from the owner beyond `launch.envPassthrough`: the shell basics and
 * FreeHand's own variables (`FREEHAND_HOME`, the owner's template home with config.json).
 */
export const FREEHAND_ENV_ALWAYS = ["PATH", "HOME", "FREEHAND_*"];

/**
 * The driver's argv after the program (node): the CLI entry, the driver command, the `freehand`
 * executable the owner resolved, the session id, then the definition's contribution (`--model`,
 * `--append-system-prompt`). `launch.extraArgs` are pi's flags and are not forwarded.
 */
export function freehandArgs(input: {
  freehandPath: string;
  sessionId: string;
  paths: ClaudeRuntimePaths;
  definitionArgs: readonly string[];
}): string[] {
  return [
    input.paths.mainPath,
    FREEHAND_DRIVER_COMMAND,
    "--freehand",
    input.freehandPath,
    "--session-id",
    input.sessionId,
    ...input.definitionArgs,
  ];
}
