// pelegate reads pi's trust record without pi (adapters/project-trust.ts); pi writes it.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { savedProjectTrust } from "@jszaday/pelegate/adapters/project-trust";

test("a decision pi saved is read as pi reads it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pelegate-trust-pi-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  const inner = join(project, "inner");
  mkdirSync(inner, { recursive: true });
  const store = new ProjectTrustStore(agentDir);
  for (const [dir, decision] of [
    [project, true],
    [inner, false],
    [inner, null],
    [project, false],
  ] as const) {
    store.set(dir, decision);
    for (const cwd of [project, inner])
      assert.equal(savedProjectTrust(agentDir, cwd), store.get(cwd) ?? false, cwd);
  }
});
