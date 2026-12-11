// Parity with pi's real settings loader: the reason `fileReaders` reads each scope's file itself.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function tmpAgent(): { root: string; agentDir: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "pelegate-settings-"));
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(project, ".pi"), { recursive: true });
  return { root, agentDir, project };
}

test("probe (risk 2): pi's real SettingsManager keeps an unknown pelegate key, per scope", async () => {
  const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { root, agentDir, project } = tmpAgent();
  try {
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ pelegate: { hc: { callTimeoutMs: 1234 } } }),
    );
    writeFileSync(
      join(project, ".pi", "settings.json"),
      JSON.stringify({ pelegate: { hc: { connectTimeoutMs: 999 } } }),
    );
    const sm = SettingsManager.create(project, agentDir, { projectTrusted: true });
    const merged = sm.getSettings() as Record<string, any>;
    assert.equal(merged.pelegate.hc.callTimeoutMs, 1234);
    assert.equal(merged.pelegate.hc.connectTimeoutMs, 999, "merged view cannot tell scopes apart");
    assert.deepEqual((sm.getGlobalSettings() as Record<string, any>).pelegate, {
      hc: { callTimeoutMs: 1234 },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
