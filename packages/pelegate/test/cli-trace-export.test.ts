// An export that a signal hits while it writes its file (docs/design-trace.md, section 7, #482), by the
// real entry point: the file is there whole or not at all, and its name stays free.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HANG_GUARD, userSettings } from "./support/trace-process.ts";
import { A, traceWorld } from "./support/trace-world.ts";

const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const SIGNAL = new URL("./support/signal-on-write.ts", import.meta.url).href;

test("a signal during an export leaves the whole file or none", HANG_GUARD, async (t) => {
  const w = traceWorld(t);
  userSettings(w.dir, true);
  const writer = w.writer(A);
  writer.record();
  await writer.flush();
  const exported = async (name: string, signal: NodeJS.Signals, env: Record<string, string>) => {
    const dir = join(w.dir, name);
    mkdirSync(dir);
    const file = join(dir, "out.json");
    const child = spawn(process.execPath, ["--import", SIGNAL, MAIN, "trace", "export", file], {
      stdio: "ignore",
      ...HANG_GUARD,
      killSignal: "SIGKILL",
      env: {
        PATH: process.env.PATH,
        HOME: w.dir,
        PELEGATE_DATA_DIR: w.dataRoot,
        PELEGATE_TEST_SIGNAL: signal,
        ...env,
      },
    });
    const [code, by] = (await once(child, "exit")) as [number | null, string | null];
    return { file, code, by, left: readdirSync(dir) };
  };
  const [linked, unlinked, killed] = await Promise.all([
    exported("linked", "SIGTERM", {}),
    exported("unlinked", "SIGINT", { PELEGATE_TEST_NO_LINKS: "1" }),
    exported("killed", "SIGKILL", {}),
  ]);
  for (const { file, code, left } of [linked, unlinked]) {
    assert.equal(code, 0);
    assert.deepEqual(left, ["out.json"]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(Array.isArray(JSON.parse(readFileSync(file, "utf8")).traceEvents));
  }
  assert.equal(killed.by, "SIGKILL");
  assert.equal(killed.left.length, 1);
  assert.match(killed.left[0]!, /^\.pelegate-trace-export-[0-9a-f-]{36}\.tmp$/);
});
