import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import test from "node:test";

test("test-env sends HC_SOCKET to a nonexistent path under os.tmpdir()", () => {
  const socket = process.env.HC_SOCKET;
  assert.ok(socket && socket.startsWith(tmpdir()), `HC_SOCKET=${socket}`);
  assert.ok(existsSync(dirname(socket)));
  assert.equal(existsSync(socket), false);
});

test("test-env sends XDG_RUNTIME_DIR to a temp dir and marks PELEGATE_TEST", () => {
  const dir = process.env.XDG_RUNTIME_DIR;
  assert.ok(dir && dir.startsWith(tmpdir()) && existsSync(dir), `XDG_RUNTIME_DIR=${dir}`);
  assert.equal(process.env.PELEGATE_TEST, "1");
});
