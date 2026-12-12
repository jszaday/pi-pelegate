// A session id that cannot name an inbox is a usage error up front, not a crash inside a command.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));

function run(sessionId: string, t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-session-id-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return spawnSync(process.execPath, [MAIN, "whoami"], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      PELEGATE_DATA_DIR: dir,
      PELEGATE_CLI_SESSION_ID: sessionId,
    },
  });
}

test("a session id with path characters is a usage error naming the cause and the action", (t) => {
  for (const id of ["../escape", "a/b", ".hidden", "-lead"]) {
    const r = run(id, t);
    assert.equal(r.status, 64, `${id}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /cannot name an inbox[\s\S]*Action: set PELEGATE_CLI_SESSION_ID/);
  }
});

test("a well-formed session id still runs", (t) => {
  const r = run("session-1", t);
  assert.equal(r.status, 0, r.stderr);
});
