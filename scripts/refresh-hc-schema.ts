// Regenerate test/fixtures/hc.openrpc.json from `hc schema`, and let the opt-in live drift test
// capture the same document. Any `hc` command auto-starts a core, so this never runs against the
// caller's environment: it refuses unless an isolated HC_SESSION and XDG_RUNTIME_DIR are set, then
// builds a child environment with its own temp config and state dirs, records the core's pid, and
// stops that core afterwards, asserting by pid that it is gone.
//
//   HC_SESSION=pelegate-schema XDG_RUNTIME_DIR="$(mktemp -d)" npm run hc:schema

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const FIXTURE_PATH = fileURLToPath(
  new URL("../test/fixtures/hc.openrpc.json", import.meta.url),
);

const SOCKET_VARS = ["HC_SOCKET", "HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE"];

/** Throws unless `env` names an isolated hc session that cannot be the caller's real one. */
export function assertIsolated(env: NodeJS.ProcessEnv): void {
  const session = env.HC_SESSION ?? "";
  const runtime = env.XDG_RUNTIME_DIR ?? "";
  if (session === "" || session === "default") {
    throw new Error(
      "refusing to run hc: HC_SESSION is unset or `default`, which is the real session; set HC_SESSION to a unique name",
    );
  }
  if (runtime === "") {
    throw new Error(
      "refusing to run hc: XDG_RUNTIME_DIR is unset, so the real runtime dir would be used; set it to a fresh `mktemp -d`",
    );
  }
  const rel = relative(resolve(tmpdir()), resolve(runtime));
  if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) {
    throw new Error(
      `refusing to run hc: XDG_RUNTIME_DIR ${runtime} is outside ${tmpdir()}; point it at a fresh temp dir`,
    );
  }
}

function isolatedEnv(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; cleanup: () => void } {
  assertIsolated(env);
  // hc reads a `socket` override from $XDG_CONFIG_HOME/herdr-core/config.toml before the runtime
  // dir, so config and state get their own empty temp dirs too.
  const config = mkdtempSync(join(tmpdir(), "pelegate-hc-config-"));
  const state = mkdtempSync(join(tmpdir(), "pelegate-hc-state-"));
  const child: NodeJS.ProcessEnv = { ...env, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state };
  for (const name of SOCKET_VARS) delete child[name];
  return {
    env: child,
    cleanup: () => {
      rmSync(config, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    },
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run `hc schema` in an isolated session and return its stdout. Records the auto-started core's
 * pid, stops it with `hc server stop` under the same env, and throws if it is still alive.
 */
export function captureHcSchema(env: NodeJS.ProcessEnv = process.env, hc = "hc"): string {
  const iso = isolatedEnv(env);
  const run = (args: string[]) =>
    execFileSync(hc, args, { env: iso.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let corePid: number | undefined;
  let schema: string | undefined;
  let failure: unknown;
  try {
    schema = run(["schema"]);
    // TODO(hc-schema-pid): the `hc server status` output format was not probed (no more live hc
    // runs); this reads the first `pid` number. Confirm against hc 0.1.23 before relying on it.
    const status = run(["server", "status"]);
    const match = /pid\D{0,8}(\d+)/i.exec(status);
    if (match) corePid = Number(match[1]);
  } catch (err) {
    failure = err;
  }
  try {
    run(["server", "stop"]);
  } catch (err) {
    process.stderr.write(
      `hc server stop failed (${(err as Error).message}); stop the core for HC_SESSION=${env.HC_SESSION} by hand\n`,
    );
  }
  iso.cleanup();
  if (failure) throw failure;
  if (corePid !== undefined && alive(corePid)) {
    throw new Error(
      `the isolated hc core (pid ${corePid}) is still running after \`hc server stop\`; kill that pid by hand`,
    );
  }
  if (corePid === undefined) {
    process.stderr.write(
      "could not read the core pid from `hc server status`; verify no core remains for this HC_SESSION\n",
    );
  }
  return schema!;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const text = captureHcSchema();
    JSON.parse(text);
    writeFileSync(FIXTURE_PATH, text);
    // The repo formats JSON fixtures; keep `npm run format:check` green after a refresh.
    execFileSync("npx", ["oxfmt", FIXTURE_PATH], { stdio: "inherit" });
    process.stdout.write(`wrote ${FIXTURE_PATH}\n`);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exitCode = 1;
  }
}
