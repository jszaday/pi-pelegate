// The trace commands through the real entry point (docs/design-trace.md, section 7, #482): what
// cli/main.ts does for them. What they do is in src/cli/trace.test.ts; the export is started in
// cli-trace-export.test.ts.

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pelegate } from "./support/cli-process.ts";
import { HANG_GUARD, userSettings } from "./support/trace-process.ts";
import { A, traceWorld } from "./support/trace-world.ts";

test("keep and clear need neither a session nor hc, and load no runtime", HANG_GUARD, async (t) => {
  const w = traceWorld(t);
  userSettings(w.dir, true);
  const writer = w.writer(A);
  writer.record();
  await writer.flush();
  const run = (action: string) => {
    const env = { PELEGATE_DATA_DIR: w.dataRoot, PELEGATE_CLI_SESSION_ID: "", HC_SESSION: "a/b" };
    const r = pelegate(t, ["trace", action], { dir: w.dir, env, timeoutMs: HANG_GUARD.timeout });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(
      r.loaded.filter((m) =>
        /^(cli\/(session-main|owner-|child-|mcp)|runtime\/|backend\/)/.test(m),
      ),
      [],
    );
    return (JSON.parse(r.stdout) as { value: Record<string, unknown> }).value;
  };
  const { name } = run("keep");
  assert.deepEqual(w.keptNames(), [name]);
  assert.deepEqual(run("clear"), { liveFiles: 1, keptWindows: 1, temporary: 0 });
  assert.deepEqual([...readdirSync(w.live), ...readdirSync(join(w.root, "kept"))], []);
});
