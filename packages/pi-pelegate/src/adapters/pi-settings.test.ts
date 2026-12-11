import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadPiSettings, piAgentDir } from "./pi-settings.ts";

function dirs(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "pelegate-settings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ pelegate: { ui: { statusWidgetMaxRows: 3 } } }),
  );
  writeFileSync(
    join(cwd, ".pi", "settings.json"),
    JSON.stringify({ pelegate: { ui: { statusWidgetMaxRows: 5 } } }),
  );
  return { agentDir, cwd };
}

test("reads the global file from pi's agent dir and the project file only when trusted", (t) => {
  const { agentDir, cwd } = dirs(t);
  let trusted = false;
  const input = { agentDir, cwd, isProjectTrusted: () => trusted };
  const untrusted = loadPiSettings(input);
  assert.equal(untrusted.settings.ui.statusWidgetMaxRows, 3);
  assert.equal(untrusted.sources.get("ui.statusWidgetMaxRows"), "global");
  assert.ok(untrusted.issues.some((i) => /not trusted/.test(i.message)));
  trusted = true; // read on every load, as ctx.isProjectTrusted is
  const resolved = loadPiSettings(input);
  assert.equal(resolved.settings.ui.statusWidgetMaxRows, 5);
  assert.equal(resolved.sources.get("ui.statusWidgetMaxRows"), "project");
});

test("piAgentDir is pi's agent directory", () => {
  assert.equal(piAgentDir(), process.env.PI_CODING_AGENT_DIR);
});
