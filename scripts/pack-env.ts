// Environment helpers for `scripts/pack-smoke.ts`, kept apart so `test/pack-env.test.ts` can exercise them.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A copy of `env` without the variables that carry a caller's pelegate or hc context (`PELEGATE_*`,
 * `HC_*`). Run from inside a delegated agent, the installed CLI would otherwise read the parent's mailbox,
 * run id and terminal. The test environment (`scripts/test-env.mjs`) removes the same context.
 */
export function withoutAgentContext(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env))
    if (!name.startsWith("PELEGATE_") && !name.startsWith("HC_")) kept[name] = value;
  return kept;
}

const SHORT_BASE = "/tmp";

/**
 * Creates the smoke's work directory `<base>/<prefix>XXXXXX` under the first candidate base where that
 * works, and returns its real path. The default candidates are `/tmp` (`/private/tmp` on macOS), then
 * `os.tmpdir()`: the hc sockets the installed CLI is given live under the directory, and a default macOS
 * `TMPDIR` (`/var/folders/..`) leaves too little room for them. A candidate that is missing, unreadable or
 * read-only is skipped; if none works, an error names every candidate with its cause. Real paths keep
 * path comparisons exact when a base is a symlink.
 *
 * This does not reuse `shortRoot` (`packages/pelegate/test/support/short-root.ts`): that helper needs a test
 * context for cleanup and falls back to an unresolved `os.tmpdir()`, and scripts must not import test support.
 */
export function shortWorkDir(
  prefix: string,
  candidates: readonly string[] = [SHORT_BASE, tmpdir()],
): string {
  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      return realpathSync(mkdtempSync(join(realpathSync(candidate), prefix)));
    } catch (error) {
      errors.push(`${candidate}: ${String(error)}`);
    }
  }
  throw new Error(
    `cannot create a work directory under any of ${candidates.join(", ")} (${errors.join("; ")}). Action: make /tmp writable, or set TMPDIR to a writable directory if /tmp is unavailable.`,
  );
}
