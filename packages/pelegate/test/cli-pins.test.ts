// The command line of a delegated child's hooks and MCP server wins over its environment, which a
// project's Claude Code settings can set.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const MAIN = join(import.meta.dirname, "..", "src", "cli", "main.ts");

test("main.ts applies --pin over the environment", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-pins-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (args: string[]) =>
    spawnSync(process.execPath, [MAIN, ...args, "status-line"], {
      encoding: "utf8",
      input: "{}",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        PELEGATE_CLI_DEBUG: "1",
        PELEGATE_CLI_SESSION_ID: "session",
        PI_CODING_AGENT_DIR: join(dir, "from-environment"),
      },
    }).stderr;
  assert.match(run([]), /from-environment/, "control");
  const pinned = run(["--pin", `PI_CODING_AGENT_DIR=${join(dir, "from-command-line")}`]);
  assert.match(pinned, /from-command-line/);
  assert.doesNotMatch(pinned, /from-environment/);
});
