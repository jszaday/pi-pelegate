import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate tests from the user's real herdr-core session and pi config.
for (const name of [
  "HC_SOCKET",
  "HC_TERMINAL_SOCKET",
  "HC_TERMINAL_ID",
  "HC_SCOPE",
  "HC_SESSION",
]) {
  delete process.env[name];
}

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
