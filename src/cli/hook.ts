// Pure helpers for the Claude Code hook integration: the hook's stdin payload and the settings
// JSON that registers `pelegate hook rewake`. No I/O; `main.ts` reads stdin and prints the result.

import type { HcBackend } from "../ports/hc.ts";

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

export type PeerHc = Pick<HcBackend, "get" | "list" | "label">;

/**
 * The hc handle `hook rewake` gives the peer service: label removals become no-ops, so the
 * `pelegate.peer*` labels stay on the terminal after the watch exits. Between one watch ending
 * and the next re-arm a sender can then still resolve this session, and its message waits in the
 * inbox for the next arm (at-least-once) instead of failing with `not_found`. This is safe because
 * `PeerServiceImpl.list` reads live terminals only (see `#unlabel` in services/peers.ts), so the
 * label of a finished terminal is ignored; `/clear` is covered because the new session id's arm
 * relabels the terminal. Plain `watch` keeps the service's own unlabel.
 */
export function keepPeerLabels(hc: PeerHc): PeerHc {
  return {
    get: (terminal, signal) => hc.get(terminal, signal),
    list: (params, signal) => hc.list(params, signal),
    async label(terminal, labels, signal) {
      if (Object.values(labels).every((value) => value === "")) {
        const live = await hc.get(terminal, signal);
        if (live !== undefined) return live;
      }
      return hc.label(terminal, labels, signal);
    },
  };
}
