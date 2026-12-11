// Pure resolution of the CLI's agent directory, session id and display name from an injected
// `Env` record. Only `main.ts` reads `process.env`; everything here receives the record.

import { join } from "node:path";
import type { Env } from "../ports/runtime.ts";

export type Resolved<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * pi's agent directory: PI_CODING_AGENT_DIR (with a leading `~` expanded), else `~/.pi/agent`.
 * Mirrors pi's `getAgentDir()` so the CLI shares the extension's data root without importing pi;
 * a test compares the two.
 */
// TODO(#61): the default data root is `<pi agent dir>/pelegate` (`resolveDataRoot` in
// adapters/env-reader.ts), so the CLI's default is coupled to pi's directory layout. Current
// behavior: share pi's root so CLI and pi sessions see each other's inboxes; `PELEGATE_DATA_DIR`
// overrides it. A host-neutral default (XDG) is deferred.
export function resolveAgentDir(env: Env, home: string): string {
  const dir = env.PI_CODING_AGENT_DIR;
  if (dir) {
    if (dir === "~") return home;
    if (dir.startsWith("~/")) return join(home, dir.slice("~/".length));
    return dir;
  }
  return join(home, ".pi", "agent");
}

/** Where a session id came from; the display-name default is derived from it. */
export type SessionHost = "cli" | "claude";

export interface CliSession {
  sessionId: string;
  host: SessionHost;
}

/**
 * The inbox identity of this CLI process. A pid-derived fallback is deliberately absent: every
 * invocation would get a new id and leave an orphaned inbox behind.
 */
export function resolveSession(env: Env): Resolved<CliSession> {
  const own = env.PELEGATE_CLI_SESSION_ID;
  if (own) return { ok: true, value: { sessionId: own, host: "cli" } };
  const claude = env.CLAUDE_CODE_SESSION_ID;
  if (claude) return { ok: true, value: { sessionId: claude, host: "claude" } };
  return {
    ok: false,
    message:
      "No session id: neither PELEGATE_CLI_SESSION_ID nor CLAUDE_CODE_SESSION_ID is set, and a process-derived id would leak an inbox per run. " +
      "Action: export PELEGATE_CLI_SESSION_ID=<a stable id for this agent session> and run again.",
  };
}

/** PELEGATE_CLI_NAME, else `<host>-<terminalId>` (`<host>-nohc` outside hc). */
export function resolveName(env: Env, host: SessionHost, terminalId: string | undefined): string {
  return env.PELEGATE_CLI_NAME || `${host}-${terminalId ?? "nohc"}`;
}

/**
 * The hook variant: the session id in the hook's stdin payload wins over the environment, since
 * Claude Code writes the id of the session the hook fired for (it changes on `/clear`).
 */
export function resolveHookSession(
  env: Env,
  stdinSessionId: string | undefined,
): Resolved<CliSession> {
  if (stdinSessionId) return { ok: true, value: { sessionId: stdinSessionId, host: "claude" } };
  return resolveSession(env);
}
