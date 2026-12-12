// The `pelegate` command the model's shell can run (docs/cli.md, "FreeHand as an owner"): FreeHand's
// one tool is `bash`, and pelegate is usually not on the PATH of a source checkout, so the launcher
// writes a 0700 script into its own state directory and puts that directory first on the PATH it
// gives FreeHand. The script runs the node that runs the launcher, with this build's `main.ts`, so
// the client always matches the server it talks to.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_DIR_MODE, writeFileAtomically } from "../store/fs-atomic.ts";

const SCRIPT_MODE = 0o700; // pelegate-protocol: owner-only, executable

/** POSIX single-quoting for one word of a script. */
const quote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** The script text: node, its flags, this build's `main.ts`, then the caller's arguments. */
export function shimScript(paths: {
  nodePath: string;
  nodeArgs: readonly string[];
  mainPath: string;
}): string {
  return `#!/bin/sh\nexec ${[paths.nodePath, ...paths.nodeArgs, paths.mainPath].map(quote).join(" ")} "$@"\n`;
}

/**
 * Writes `<stateDir>/bin/pelegate` and returns the directory to prepend to the PATH. Throws, with
 * cause and action, when it cannot be written.
 */
export function writeShim(
  stateDir: string,
  paths: { nodePath: string; nodeArgs: readonly string[]; mainPath: string },
): string {
  const bin = join(stateDir, "bin");
  try {
    mkdirSync(bin, { recursive: true, mode: PRIVATE_DIR_MODE });
    writeFileAtomically(join(bin, "pelegate"), shimScript(paths), SCRIPT_MODE);
  } catch (error) {
    throw new Error(
      `pelegate cannot write the \`pelegate\` command for FreeHand's shell in ${bin}: ${error instanceof Error ? error.message : String(error)}. Action: check that ${stateDir} is writable and has space, then start again.`,
      { cause: error },
    );
  }
  return bin;
}
