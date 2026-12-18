// Endpoint resolution (design section 4.1, amendments F8, C1, S5). A pure function of the injected
// env record, the `hc.socketPath` setting, the uid, the platform and a small file-system reader: it reads no
// process.env and touches no disk by itself. It mirrors hc's own `Paths::from_env`, with the
// setting and HC_TERMINAL_SOCKET placed first.

import { join, posix } from "node:path";
import type { HcEndpoint, HcEndpointInput, HcEndpointSource } from "../ports/hc.ts";
import { hcError } from "./hc-rpc.ts";

/** The reads resolution needs, injected so it stays pure. */
export interface HcEndpointFs {
  /** File contents, or undefined when the file is missing or unreadable. */
  readText(path: string): string | undefined;
  isDir(path: string): boolean;
  /** Resolved real path, or undefined when the path does not exist. */
  realpath(path: string): string | undefined;
}

const SUN_PATH_BYTES = 108; // pelegate-protocol: sockaddr_un.sun_path on Linux (and the default); hc allows one less (NUL)
const SUN_PATH_BYTES_BSD = 104; // pelegate-protocol: sockaddr_un.sun_path on macOS and the BSDs, NUL included
/** Platforms whose `sun_path` is 104 bytes; every other platform keeps the 108-byte limit. */
const BSD_SUN_PATH_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set([
  "darwin",
  "freebsd",
  "netbsd",
  "openbsd",
]);
const HOLDER_ID_CHARS = 8; // pelegate-protocol: hex digits in a holder socket name (hc paths.rs HOLDER_ID)
const FORBIDDEN_SESSION_CHARS = '/\\:*?"<>|'; // pelegate-protocol: characters hc refuses in HC_SESSION

const nonEmpty = (v: string | undefined): string | undefined => (v ? v : undefined);

/** The `socket = "..."` value of config.toml's top-level table, or undefined. */
export function parseConfigSocket(toml: string): string | undefined {
  for (const raw of toml.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) return undefined; // Past the top-level table.
    const m = /^socket\s*=\s*(?:"(?<basic>(?:[^"\\]|\\.)*)"|'(?<literal>[^']*)')\s*(?:#.*)?$/.exec(
      line,
    );
    if (!m) continue;
    const value = m.groups?.literal ?? (m.groups?.basic ?? "").replace(/\\(["\\])/g, "$1");
    return value === "" ? undefined : value;
  }
  return undefined;
}

function defaultSocket(env: HcEndpointInput["env"], uid: number, fs: HcEndpointFs): string {
  const session = (env.HC_SESSION ?? "").trim() || "default";
  if (
    session === "." ||
    session === ".." ||
    [...session].some((c) => c < " " || FORBIDDEN_SESSION_CHARS.includes(c))
  ) {
    throw hcError(
      "invalid_params",
      `HC_SESSION ${JSON.stringify(session)} cannot be a folder name; use letters, digits, - _ . or unset HC_SESSION`,
    );
  }
  const home = nonEmpty(env.HOME) ?? "/";
  const stateHome = nonEmpty(env.XDG_STATE_HOME) ?? join(home, ".local", "state");
  const state = join(stateHome, "herdr-core", session);
  const xdgRun = nonEmpty(env.XDG_RUNTIME_DIR);
  const userRun = `/run/user/${uid}`;
  const runBase = xdgRun ?? (fs.isDir(userRun) ? userRun : undefined);
  const run = runBase === undefined ? state : join(runBase, "herdr-core");
  return join(run, `${session}.sock`);
}

/** hc's `holder_socket`: the socket path with its extension replaced by `holder.sock`. */
function holderSocket(socketPath: string): string {
  const base = posix.basename(socketPath);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return join(posix.dirname(socketPath), `${stem}.holder.sock`);
}

/** The `sockaddr_un.sun_path` size on `platform`, its terminating NUL included. */
function sunPathBytes(platform: NodeJS.Platform): number {
  return BSD_SUN_PATH_PLATFORMS.has(platform) ? SUN_PATH_BYTES_BSD : SUN_PATH_BYTES;
}

function checkLength(socketPath: string, platform: NodeJS.Platform): void {
  const max = sunPathBytes(platform) - 1;
  const socketBytes = Buffer.byteLength(socketPath);
  const holderBytes = Buffer.byteLength(holderSocket(socketPath)) + 1 + HOLDER_ID_CHARS;
  const longest = Math.max(socketBytes, holderBytes);
  if (longest > max) {
    throw hcError(
      "path_too_long",
      `the hc socket path ${socketPath} needs ${longest} bytes (its .holder.<8hex>.sock sibling included) but a Unix socket path on ${platform} holds at most ${max}; use a shorter HC_SESSION or XDG_RUNTIME_DIR, or set hc.socketPath to a shorter path`,
    );
  }
}

export function resolveHcEndpoint(input: HcEndpointInput, fs: HcEndpointFs): HcEndpoint {
  const { env } = input;
  let source: HcEndpointSource;
  let socketPath: string;
  const setting = nonEmpty(input.socketPathSetting);
  const terminalSocket = nonEmpty(env.HC_TERMINAL_SOCKET);
  const socketEnv = nonEmpty(env.HC_SOCKET);
  if (setting !== undefined) {
    source = "setting";
    socketPath = setting;
  } else if (terminalSocket !== undefined) {
    source = "HC_TERMINAL_SOCKET";
    socketPath = terminalSocket;
  } else if (socketEnv !== undefined) {
    source = "HC_SOCKET";
    socketPath = socketEnv;
  } else {
    const home = nonEmpty(env.HOME) ?? "/";
    const configHome = nonEmpty(env.XDG_CONFIG_HOME) ?? join(home, ".config");
    const text = fs.readText(join(configHome, "herdr-core", "config.toml"));
    const configured = text === undefined ? undefined : parseConfigSocket(text);
    if (configured !== undefined) {
      source = "config";
      socketPath = configured;
    } else {
      source = "runtime-dir";
      socketPath = defaultSocket(env, input.uid, fs);
    }
  }
  checkLength(socketPath, input.platform);

  const endpoint: HcEndpoint = { socketPath, source };
  const terminalId = nonEmpty(env.HC_TERMINAL_ID);
  if (
    terminalId !== undefined &&
    terminalSocket !== undefined &&
    sameSocket(terminalSocket, socketPath, fs)
  ) {
    endpoint.callerTerminalId = terminalId;
  }
  return endpoint;
}

/** Path identity by real path when both exist, else by the literal string. */
function sameSocket(a: string, b: string, fs: HcEndpointFs): boolean {
  if (a === b) return true;
  const ra = fs.realpath(a);
  const rb = fs.realpath(b);
  return ra !== undefined && rb !== undefined && ra === rb;
}
