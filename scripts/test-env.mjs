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
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
