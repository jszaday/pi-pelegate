// Isolated environment for the opt-in smoke run (design section 7). Every hc and pi process the
// smoke starts gets this env, so nothing reaches the user's real herdr-core session.
//
// Safety rules (checked by `assertIsolated`, unit-tested in test/smoke/env.test.ts):
// - HC_SOCKET, HC_TERMINAL_SOCKET, HC_TERMINAL_ID, HC_SCOPE and every PELEGATE_* variable are
//   removed, so the smoke never addresses an inherited core and never looks like a child.
// - HC_SESSION is unique per run; XDG_RUNTIME_DIR, XDG_STATE_HOME, XDG_CONFIG_HOME,
//   XDG_DATA_HOME, XDG_CACHE_HOME and PI_CODING_AGENT_DIR point at fresh dirs under one temp base.
// - The socket hc will use is derived the way hc derives it and must lie inside that base, must
//   not be under /run/user/<uid>/herdr-core/, must not equal any socket the parent env named,
//   and must fit herdr-core's sun_path limit including its `.holder.<8hex>.sock` sibling.
// - PELEGATE_TEST=1 is set, so pelegate's own guard (backend/hc-rpc.ts) refuses any socket
//   outside os.tmpdir() in the root and, through launch.envPassthrough, in every child.

import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { resolveHcEndpoint } from "@jszaday/pelegate/backend/hc-endpoint";
import { SMOKE } from "./config.ts";

export const REMOVED_VARS = ["HC_SOCKET", "HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE"];

export interface SmokeDirs {
  base: string;
  run: string;
  state: string;
  config: string;
  data: string;
  cache: string;
  agentDir: string;
  work: string;
}

export interface IsolatedEnv {
  env: NodeJS.ProcessEnv;
  dirs: SmokeDirs;
  session: string;
  socket: string;
}

/** Sockets the parent environment points at; the isolated socket must differ from all of them. */
export function inheritedSockets(parent: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const name of ["HC_SOCKET", "HC_TERMINAL_SOCKET"]) {
    const value = parent[name];
    if (value) out.push(value);
  }
  const session = parent.HC_SESSION?.trim() || "default";
  if (parent.XDG_RUNTIME_DIR)
    out.push(join(parent.XDG_RUNTIME_DIR, "herdr-core", `${session}.sock`));
  return out;
}

/** hc's own derivation (amendment S5) for an env with no HC_SOCKET and no config.toml socket. */
export function socketFor(env: NodeJS.ProcessEnv): string {
  const run = env.XDG_RUNTIME_DIR;
  if (!run)
    throw new Error(
      "smoke: XDG_RUNTIME_DIR is unset in the isolated env; the smoke must set it to a temp dir",
    );
  const session = env.HC_SESSION?.trim() || "default";
  return join(run, "herdr-core", `${session}.sock`);
}

const inside = (path: string, root: string): boolean => {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

/**
 * Throws, naming the cause and the action, unless `env` is safely isolated under `base`.
 * `parent` is the environment the smoke was started from.
 */
export function assertIsolated(
  env: NodeJS.ProcessEnv,
  base: string,
  parent: NodeJS.ProcessEnv,
  uid: number,
): string {
  for (const name of REMOVED_VARS)
    if (env[name] !== undefined)
      throw new Error(
        `smoke refused: ${name} is still set in the isolated env; remove it before starting any hc or pi process`,
      );
  for (const name of Object.keys(env))
    if (name.startsWith("PELEGATE_") && name !== "PELEGATE_TEST")
      throw new Error(
        `smoke refused: ${name} is set, which would make the root pi a pelegate child; unset it`,
      );
  if (!env.HC_SESSION?.startsWith(SMOKE.sessionPrefix))
    throw new Error(
      `smoke refused: HC_SESSION ${JSON.stringify(env.HC_SESSION)} lacks the ${SMOKE.sessionPrefix} prefix; build the env with isolatedEnv()`,
    );
  for (const name of [
    "XDG_RUNTIME_DIR",
    "XDG_STATE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "PI_CODING_AGENT_DIR",
  ]) {
    const value = env[name];
    if (!value || !inside(value, base))
      throw new Error(
        `smoke refused: ${name}=${JSON.stringify(value)} is not inside the temp base ${base}; point it at a fresh temp dir`,
      );
  }
  const socket = socketFor(env);
  if (!inside(socket, base))
    throw new Error(
      `smoke refused: socket ${socket} is not inside the temp base ${base}; check XDG_RUNTIME_DIR`,
    );
  if (socket.startsWith(`/run/user/${uid}/herdr-core/`))
    throw new Error(
      `smoke refused: socket ${socket} is in the user's real herdr-core directory; set XDG_RUNTIME_DIR to a temp dir`,
    );
  for (const other of inheritedSockets(parent))
    if (other === socket)
      throw new Error(
        `smoke refused: socket ${socket} equals the inherited socket of the parent env; use a fresh HC_SESSION and XDG_RUNTIME_DIR`,
      );
  // One definition of the socket-path limit: hc-endpoint's own length check (platform-dependent,
  // holder sibling included), so the guard cannot accept a path the product then refuses (#325).
  try {
    resolveHcEndpoint(
      {
        env: { HC_SOCKET: socket },
        socketPathSetting: "",
        uid,
        platform: process.platform,
      },
      {
        readText: () => undefined,
        isDir: () => false,
        realpath: () => undefined,
      },
    );
  } catch (err) {
    throw new Error(
      `smoke refused: ${err instanceof Error ? err.message : String(err)}; set TMPDIR to a shorter directory`,
    );
  }
  return socket;
}

/**
 * Removes the oldest kept smoke bases under `tmp` (directories named `<tmpPrefix><6 random characters>`,
 * owned by `uid`, not symlinks) beyond the newest `keep`, and returns their paths. A base modified
 * less than `minAgeMs` before `now` is never removed and does not count against `keep`, because it
 * may belong to a run in progress. Anything else in `tmp` is left alone.
 */
export function pruneKeptRuns(
  tmp: string,
  keep: number,
  minAgeMs: number,
  now: number,
  uid = process.getuid?.() ?? 0,
): string[] {
  const pattern = new RegExp(`^${SMOKE.tmpPrefix}[A-Za-z0-9]{6}$`);
  const kept = readdirSync(tmp)
    .filter((name) => pattern.test(name))
    .map((name) => ({
      path: join(tmp, name),
      stat: lstatSync(join(tmp, name), { throwIfNoEntry: false }),
    }))
    .filter((e) => e.stat?.isDirectory() && e.stat.uid === uid && now - e.stat.mtimeMs >= minAgeMs)
    .sort((a, b) => b.stat!.mtimeMs - a.stat!.mtimeMs);
  const removed = kept.slice(keep).map((e) => e.path);
  for (const path of removed) rmSync(path, { recursive: true, force: true });
  return removed;
}

/** Creates the temp dirs and the isolated env, and checks it. */
export function isolatedEnv(
  parent: NodeJS.ProcessEnv = process.env,
  uid = process.getuid?.() ?? 0,
): IsolatedEnv {
  const base = realpathSync(mkdtempSync(join(tmpdir(), SMOKE.tmpPrefix)));
  const dirs: SmokeDirs = {
    base,
    run: join(base, "run"),
    state: join(base, "state"),
    config: join(base, "config"),
    data: join(base, "data"),
    cache: join(base, "cache"),
    agentDir: join(base, "agent"),
    work: join(base, "work"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const session = `${SMOKE.sessionPrefix}${process.pid}-${randomBytes(SMOKE.sessionRandBytes).toString("hex")}`;
  const env: NodeJS.ProcessEnv = { ...parent };
  for (const name of REMOVED_VARS) delete env[name];
  // The pi-bg scenario asserts the default pelegate sets for children (#58), so a value the caller
  // exported must not replace it.
  delete env.PI_BG_LEFTOVERS;
  for (const name of Object.keys(env)) if (name.startsWith("PELEGATE_")) delete env[name];
  Object.assign(env, {
    HC_SESSION: session,
    XDG_RUNTIME_DIR: dirs.run,
    XDG_STATE_HOME: dirs.state,
    XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data,
    XDG_CACHE_HOME: dirs.cache,
    PI_CODING_AGENT_DIR: dirs.agentDir,
    PI_PROGRAM_STATUS: "1",
    PELEGATE_TEST: "1",
  });
  const socket = assertIsolated(env, base, parent, uid);
  return { env, dirs, session, socket };
}
