// Environment helpers for `scripts/pack-smoke.ts`, kept apart so `test/pack-env.test.ts` can exercise them.
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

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
 * The directory to create the smoke's work directory in: `/tmp` resolved to a real path (`/private/tmp` on
 * macOS), because the hc sockets the installed CLI is given live under it and a default macOS `TMPDIR`
 * (`/var/folders/..`) leaves too little room for them. Falls back to `os.tmpdir()`, resolved, where `/tmp`
 * is absent. Real paths on both sides keep path comparisons exact when `TMPDIR` is a symlink.
 */
export function shortBase(): string {
  for (const candidate of [SHORT_BASE, tmpdir()]) {
    try {
      return realpathSync(candidate);
    } catch {
      // try the next
    }
  }
  return tmpdir();
}
