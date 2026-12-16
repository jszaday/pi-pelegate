import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "pelegate.js");

/** A package directory holding the launcher and the given entry files, each printing its own path. */
function layout(t: { after(fn: () => void): void }, entries: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-bin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{ "type": "module" }\n');
  mkdirSync(join(dir, "bin"));
  copyFileSync(LAUNCHER, join(dir, "bin", "pelegate.js"));
  for (const entry of entries) {
    mkdirSync(join(dir, dirname(entry)), { recursive: true });
    writeFileSync(join(dir, entry), `console.log(${JSON.stringify(entry)});\n`);
  }
  return dir;
}

const launch = (dir: string) =>
  spawnSync(process.execPath, [join(dir, "bin", "pelegate.js")], { encoding: "utf8" });

test("the launcher runs the TypeScript source in a checkout, even next to a leftover dist/", (t) => {
  const result = launch(layout(t, ["src/cli/main.ts", "dist/cli/main.js"]));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "src/cli/main.ts");
});

test("the launcher runs the compiled dist/ in the packed layout", (t) => {
  const result = launch(layout(t, ["dist/cli/main.js"]));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "dist/cli/main.js");
});

test("the launcher names a broken install and the action when no entry exists", (t) => {
  const result = launch(layout(t, []));
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /^pelegate: broken install: neither .*src\/cli\/main\.ts nor .*dist\/cli\/main\.js exists\. Action: reinstall the package/,
  );
  assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND/);
});
