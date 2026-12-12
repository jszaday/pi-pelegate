// The CLI's `resolveAgentDir` mirrors pi's `getAgentDir()` without importing pi; this pins the two.
import assert from "node:assert/strict";
import { homedir } from "node:os";
import test from "node:test";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { resolveAgentDir } from "@jszaday/pelegate/cli/config";

test("agent dir matches pi's getAgentDir() so the CLI and the extension share a data root", (t) => {
  const saved = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  });
  for (const value of ["/data/pi", "~/pi-agent", "~", undefined]) {
    if (value === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = value;
    assert.equal(
      resolveAgentDir(process.env, homedir()),
      getAgentDir(),
      `PI_CODING_AGENT_DIR=${value}`,
    );
  }
  // The comparison can fail: a different directory is not pi's.
  assert.notEqual(resolveAgentDir({ PI_CODING_AGENT_DIR: "/elsewhere" }, homedir()), getAgentDir());
});
