// The real entry point, run as a child process: help and version need no session, no hc and no
// settings, and the hook commands keep their exit-code contract for a human who runs them by hand.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));

function pelegate(...args: string[]) {
  const run = spawnSync(process.execPath, [MAIN, ...args], { encoding: "utf8" });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

test("--help prints the overview on stdout and exits 0", () => {
  const run = pelegate("--help");
  assert.equal(run.status, 0);
  assert.match(run.stdout, /^pelegate - message and supervise agents/);
  assert.match(run.stdout, /CLAUDE CODE INTEGRATION \(experimental\)/);
  assert.equal(run.stderr, "");
});

test("--version prints the package version", () => {
  const run = pelegate("--version");
  assert.equal(run.status, 0);
  assert.match(run.stdout, /^pelegate \d+\.\d+\.\d+\S*\n$/);
});

test("hook rewake --help prints its page and exits 0 (help is not intercepted before parsing)", () => {
  const run = pelegate("hook", "rewake", "--help");
  assert.equal(run.status, 0);
  assert.match(run.stdout, /^pelegate hook rewake \[--timeout-ms N\]/);
  assert.equal(run.stderr, "");
  assert.equal(pelegate("hook", "stop", "-h").status, 0);
});

test("an unknown option exits 64 with the cause and the hint on stderr", () => {
  const run = pelegate("watch", "--tex");
  assert.equal(run.status, 64);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /Unknown option "--tex" for `watch`\. Did you mean `--text`\?/);
  assert.match(run.stderr, /Action: run `pelegate watch --help`/);
});

test("a bad option to hook rewake keeps the hook contract: message on stderr, exit 0", () => {
  const run = pelegate("hook", "rewake", "--nope");
  assert.equal(run.status, 0);
  assert.match(run.stderr, /Unknown option "--nope" for `hook rewake`/);
});
