import assert from "node:assert/strict";
import { existsSync, fsyncSync, openSync, closeSync } from "node:fs";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import test from "node:test";

test("test-env sends HC_SOCKET to a nonexistent path under os.tmpdir()", () => {
  const socket = process.env.HC_SOCKET;
  assert.ok(socket && socket.startsWith(tmpdir()), `HC_SOCKET=${socket}`);
  assert.ok(existsSync(dirname(socket)));
  assert.equal(existsSync(socket), false);
});

test("test-env drops PELEGATE_DATA_DIR and points the pi agent dir at a temp dir", () => {
  assert.equal(process.env.PELEGATE_DATA_DIR, undefined);
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  assert.ok(agentDir && agentDir.startsWith(tmpdir()), `PI_CODING_AGENT_DIR=${agentDir}`);
});

test("test-env sends XDG_RUNTIME_DIR to a temp dir and marks PELEGATE_TEST", () => {
  const dir = process.env.XDG_RUNTIME_DIR;
  assert.ok(dir && dir.startsWith(tmpdir()) && existsSync(dir), `XDG_RUNTIME_DIR=${dir}`);
  assert.equal(process.env.PELEGATE_TEST, "1");
});

test("test-env makes fsync a no-op, for namespace and named imports alike (a real disk blew the file timeout)", () => {
  // A real fsync on a closed descriptor throws EBADF; the stub does not.
  const fd = openSync(process.execPath, "r");
  closeSync(fd);
  assert.doesNotThrow(() => fs.fsyncSync(fd));
  assert.doesNotThrow(() => fsyncSync(fd));
});
