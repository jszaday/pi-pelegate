// Pure helpers for the Claude Code hook integration: the hook's stdin payload and the settings
// JSON that registers `pelegate hook rewake`. No I/O; `main.ts` reads stdin and prints the result.

/** The hook timeout, in seconds, written into the settings; `DEFAULT_REWAKE_TIMEOUT_MS` stays under it. */
export const HOOK_TIMEOUT_SECONDS = 3600; // pelegate-protocol: Claude Code hook `timeout` is in seconds

export interface HookInput {
  sessionId?: string;
  /** SessionStart's `source`: startup, resume, clear or compact. Absent for Stop. */
  source?: string;
}

/** Reads `session_id` and `source` from the JSON Claude Code writes to a hook's stdin; anything else is ignored. */
export function parseHookInput(raw: string): HookInput {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof value !== "object" || value === null) return {};
  const { session_id: id, source } = value as Record<string, unknown>;
  return {
    ...(typeof id === "string" && id !== "" ? { sessionId: id } : {}),
    ...(typeof source === "string" ? { source } : {}),
  };
}

/** POSIX single-quoting: hook commands run through a shell, and paths may hold spaces. */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The settings object that arms `hook rewake` on SessionStart and Stop. Absolute paths mean the
 * hook does not depend on the PATH Claude Code gives it (it has no `node`).
 */
export function hookSettings(paths: { nodePath: string; mainPath: string }): object {
  const entry = {
    hooks: [
      {
        type: "command",
        command: `${shellQuote(paths.nodePath)} ${shellQuote(paths.mainPath)} hook rewake`,
        asyncRewake: true,
        timeout: HOOK_TIMEOUT_SECONDS,
      },
    ],
  };
  return { hooks: { SessionStart: [entry], Stop: [entry] } };
}
