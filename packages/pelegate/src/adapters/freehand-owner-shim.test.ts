import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { shimScript, writeShim } from "./freehand-owner-shim.ts";

test("the shim runs this build's node and main.ts with the caller's arguments, quoted for sh", () => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-fh-shim-"));
  try {
    const bin = writeShim(dir, {
      nodePath: process.execPath,
      nodeArgs: ["-p"],
      mainPath: "process.argv.slice(1).join('|')",
    });
    const path = join(bin, "pelegate");
    assert.equal(statSync(path).mode & 0o777, 0o700);
    // node -p <script> arg...: the script is the main path, so the arguments follow it.
    const out = execFileSync(path, ["tool", "it's here"], { encoding: "utf8" });
    assert.equal(out.trim(), "tool|it's here");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a path with an apostrophe is quoted, and a write failure names cause and action", () => {
  assert.match(
    shimScript({ nodePath: "/o'k/node", nodeArgs: [], mainPath: "/m.ts" }),
    /'\/o'\\''k\/node'/,
  );
  const dir = mkdtempSync(join(tmpdir(), "pelegate-fh-shim-"));
  try {
    assert.throws(
      () =>
        writeShim(join(dir, "missing", "\0bad"), { nodePath: "n", nodeArgs: [], mainPath: "m" }),
      /cannot write the `pelegate` command.*Action:/s,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
