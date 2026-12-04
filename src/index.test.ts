import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";

test("test-env removes herdr-core variables", () => {
  for (const name of [
    "HC_SOCKET",
    "HC_TERMINAL_SOCKET",
    "HC_TERMINAL_ID",
    "HC_SCOPE",
    "HC_SESSION",
  ]) {
    assert.equal(process.env[name], undefined, name);
  }
});

test("test-env points PI_CODING_AGENT_DIR at a fresh temp dir", () => {
  const dir = process.env.PI_CODING_AGENT_DIR;
  assert.ok(dir && dir.startsWith(tmpdir()));
  assert.ok(existsSync(dir));
});

test("extension factory is a no-op that guards double load", async () => {
  const { default: factory } = await import("./index.ts");
  factory({} as never);
  factory({} as never);
  assert.equal((globalThis as Record<symbol, unknown>)[Symbol.for("pelegate.loaded")], true);
});
