import fs, { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate tests from the user's real herdr-core session, pi config and pelegate state root.
for (const name of [
  "HC_SOCKET",
  "HC_TERMINAL_SOCKET",
  "HC_TERMINAL_ID",
  "HC_SCOPE",
  "HC_SESSION",
  // The state-root override: tests derive the root from the temp agent dir below.
  "PELEGATE_DATA_DIR",
]) {
  delete process.env[name];
}

// Resolve a symlinked temp root (macOS /tmp -> /private/tmp) once, so os.tmpdir() and every path derived
// from it are real paths: product code compares realpaths, and tests compare them to what they created.
// Every failure a symlinked TMPDIR caused was test-side (#239): the store, evidence and host adapters
// canonicalize their roots, and the tests compared those real paths with the link form they built.
// The socket guard in backend/hc-rpc.ts also accepts the temp root's real path (#248), so this is
// needed only by those test-side comparisons. mailbox.test.ts keeps one test on a symlinked root.
process.env.TMPDIR = realpathSync(tmpdir());

const agentDir = mkdtempSync(join(tmpdir(), "pelegate-test-"));
const socketDir = mkdtempSync(join(tmpdir(), "pelegate-test-hc-"));
const runtimeDir = mkdtempSync(join(tmpdir(), "pelegate-test-xdg-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
// A nonexistent socket inside a temp dir, and a temp XDG_RUNTIME_DIR, so any socket derivation
// lands in temp rather than the user's real /run/user/<uid>/herdr-core/.
process.env.HC_SOCKET = join(socketDir, "hc.sock");
process.env.XDG_RUNTIME_DIR = runtimeDir;
process.env.PELEGATE_TEST = "1";
process.on("exit", () => {
  for (const dir of [agentDir, socketDir, runtimeDir])
    rmSync(dir, { recursive: true, force: true });
});

// Make fsync a no-op in tests. Nothing here depends on durability, and on a real disk the lock and
// mailbox suites fsync thousands of times: ~40 s and ~25 s on ext4, which exceeds `--test-timeout` for
// the whole file on Node 22 (see issue #11). Tests that assert fsync calls wrap this stub and still see them.
fs.fsyncSync = function fsyncSyncStub() {};
syncBuiltinESMExports();
