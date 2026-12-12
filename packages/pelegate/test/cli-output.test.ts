// The CLI's final process.exit() must not cut off output a pipe has not drained yet, and a reader
// that closes early must end the run quietly. The reader is a shell pipeline because a real pipe
// (not the socket pair child_process.spawn makes) is what truncates and what raises EPIPE.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const NAME_BYTES = 120_000; // a display name big enough that `whoami` prints well over a 64 KB pipe buffer

/** Runs `whoami` into `reader`; reports the CLI's own exit code and stderr, and the reader's stdout. */
function whoami(t: { after(fn: () => void): void }, reader: string) {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-cli-output-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = `"$NODE" "$MAIN" whoami 2>"$ERR" | { ${reader}; }; echo "rc=\${PIPESTATUS[0]}" >&2`;
  const r = spawnSync("/bin/bash", ["-c", script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      NODE: process.execPath,
      MAIN,
      ERR: join(dir, "cli.err"),
      PELEGATE_DATA_DIR: dir,
      PELEGATE_CLI_SESSION_ID: "session-1",
      PELEGATE_CLI_NAME: "n".repeat(NAME_BYTES),
    },
  });
  const cliCode = /rc=(\d+)/.exec(r.stderr)?.[1];
  return { stdout: r.stdout, cliCode, stderr: r.stderr.replace(/rc=\d+\n?/, "") };
}

test("a large output to a slow pipe reader arrives complete before the CLI exits", (t) => {
  const r = whoami(t, "sleep 0.3; wc -c");
  assert.equal(r.cliCode, "0", r.stderr);
  assert.ok(Number(r.stdout.trim()) > NAME_BYTES, `only ${r.stdout.trim()} bytes arrived`);
});

test("a reader that closes early ends the run quietly with exit code 0", (t) => {
  const r = whoami(t, "head -c10 >/dev/null");
  assert.equal(r.cliCode, "0", r.stderr);
  assert.doesNotMatch(r.stderr, /EPIPE|\.ts:/);
});
