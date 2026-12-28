// A data root and the user's settings for the tests that run CLI commands with a trace.

import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { DEFAULTS } from "../../src/settings/schema.ts";
import { traceDirectories } from "../../src/store/trace-files.ts";
import { readTraceDirectory } from "../../src/store/trace-read.ts";
import { shortRoot } from "./short-root.ts";

/**
 * Only against a hang: a busy machine has taken many times what a process needs when idle. For the
 * test and for each process it starts.
 */
export const HANG_GUARD = { timeout: 120_000 };

/** The user's own settings. A short flush keeps `trace keep` from waiting a second. */
export function userSettings(dir: string, enabled: boolean): void {
  const path = join(dir, ".pi", "agent", "settings.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({ pelegate: { trace: { enabled, flushMs: 100, keepMarginMs: 0 } } }),
  );
}

export function dataRoot(t: TestContext, enabled: boolean): string {
  const dir = realpathSync(shortRoot(t));
  userSettings(dir, enabled);
  return dir;
}

/** The trace files of a data root. */
export const recorded = (dir: string) =>
  readTraceDirectory({ dir: traceDirectories(dir).live, settings: () => DEFAULTS }).files.map(
    ({ file }) => file,
  );
