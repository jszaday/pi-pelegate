// The real CLI entry point run as a child process that reports which modules it loaded
// (module-probe.ts), and the environment a delegated child's processes get.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openClaudeQueues } from "../../src/adapters/claude-queue.ts";
import { shortRoot } from "./short-root.ts";

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
const MAIN = join(SRC, "cli", "main.ts");
/** Under the runner's 10 s per file, so a run that hangs fails its own test and is not left behind. */
const RUN_TIMEOUT_MS = 6000;
const PROBE = new URL("./module-probe.ts", import.meta.url).href;

interface Cleanup {
  after(fn: () => void): void;
}

/** Runs the real entry point and reports its result and the modules it loaded, relative to `src/`. */
export function pelegate(
  t: Cleanup,
  args: string[],
  o: {
    dir?: string;
    env?: Record<string, string>;
    input?: string;
    fail?: string;
    timeoutMs?: number;
  } = {},
) {
  const dir = o.dir ?? shortRoot(t);
  const record = join(dir, "modules");
  writeFileSync(record, "");
  const r = spawnSync(process.execPath, ["--import", PROBE, MAIN, ...args], {
    encoding: "utf8",
    input: o.input ?? "",
    timeout: o.timeoutMs ?? RUN_TIMEOUT_MS,
    killSignal: "SIGKILL",
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      PELEGATE_DATA_DIR: dir,
      PELEGATE_CLI_SESSION_ID: "session-1",
      PELEGATE_TEST_MODULES: record,
      ...(o.fail === undefined ? {} : { PELEGATE_TEST_FAIL_MODULE: o.fail }),
      ...o.env,
    },
  });
  if (r.error) throw r.error;
  const loaded = readFileSync(record, "utf8")
    .split("\n")
    .filter((url) => url !== "" && url !== PROBE)
    .map((url) => fileURLToPath(url))
    .map((path) => (path.startsWith(SRC) ? path.slice(SRC.length) : path))
    .sort();
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, loaded };
}

/** A delegated child's data root: its mailbox and the contract the owner puts in the environment. */
export function child(t: Cleanup) {
  const dir = realpathSync(shortRoot(t));
  const mailbox = join(dir, "mailboxes", "0".repeat(32));
  mkdirSync(mailbox, { recursive: true });
  const env = {
    PELEGATE_CHILD: "1",
    PELEGATE_CHILD_TURN_HOOKS: "1",
    PELEGATE_WATCH_BACKSTOP_MS: "10000",
    PELEGATE_MAILBOX: mailbox,
    PELEGATE_RUN_ID: "11111111-1111-4111-8111-111111111111",
    PELEGATE_OWNER_SESSION_ID: "owner",
    PELEGATE_SCOPE: "owner",
    PELEGATE_LABEL: "worker",
    PELEGATE_DEPTH: "1",
    PELEGATE_DEFINITION: "default",
    PELEGATE_ALLOWED_DEFINITIONS: "",
  };
  return { dir, mailbox, env, queues: openClaudeQueues(join(dir, "mailboxes"), mailbox) };
}
