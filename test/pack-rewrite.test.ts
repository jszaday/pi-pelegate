import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  missingTargets,
  packedManifest,
  pendingBackups,
  publishDirectoryRefusal,
} from "../scripts/pack-rewrite.ts";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, "..", "scripts", "pack-rewrite.ts");

const source = {
  name: "demo",
  bin: { demo: "./bin/demo.js" },
  exports: {
    "./core/*": "./src/core/*.ts",
    "./experimental/claude": "./src/experimental/claude.ts",
    "./testing/*": "./test/support/*.ts",
    "./package.json": "./package.json",
  },
  files: ["src", "!src/**/*.test.ts", "claude-plugin", "NOTICE"],
};

test("packedManifest points exports at dist, keeps bin, drops test-only exports and src from files", () => {
  const packed = packedManifest(source);
  assert.deepEqual(packed.bin, { demo: "./bin/demo.js" });
  assert.deepEqual(packed.exports, {
    "./core/*": { types: "./dist/core/*.d.ts", default: "./dist/core/*.js" },
    "./experimental/claude": {
      types: "./dist/experimental/claude.d.ts",
      default: "./dist/experimental/claude.js",
    },
    "./package.json": "./package.json",
  });
  assert.deepEqual(packed.files, ["dist", "claude-plugin", "NOTICE"]);
  assert.equal(source.exports["./core/*"], "./src/core/*.ts", "the source manifest is not mutated");
});

// npm publish uploads the source manifest, so a bin the rewrite would have to move links nothing
// after a registry install (#217); the pack must fail instead.
test("packedManifest refuses a bin that only the rewritten manifest could reach", () => {
  for (const file of ["./src/cli/main.ts", "./src/cli/main.js", "src/cli/main.js", "./bin/demo.ts"])
    assert.throws(
      () => packedManifest({ ...source, bin: { demo: file } }),
      /npm publish uploads the source manifest.*Action: point it at a JavaScript launcher outside src\//,
      file,
    );
  assert.throws(
    () => packedManifest({ ...source, name: "@scope/demo", bin: "./src/cli/main.ts" }),
    /bin\["demo"\] is "\.\/src\/cli\/main\.ts"/,
    "a string bin is one command named after the unscoped package",
  );
});

// #219: the guard script belongs to the source manifest; the tarball's copy would name a script it
// does not ship, and it is the tarball that is published.
test("packedManifest drops prepublishOnly and keeps the other scripts", () => {
  const scripts = {
    prepublishOnly: "node guard.ts",
    prepack: "node pack.ts",
    postpack: "node pack.ts",
  };
  assert.deepEqual(packedManifest({ ...source, scripts }).scripts, {
    prepack: "node pack.ts",
    postpack: "node pack.ts",
  });
  assert.equal(packedManifest(source).scripts, undefined, "no scripts in, none out");
  assert.deepEqual(scripts.prepublishOnly, "node guard.ts", "the source manifest is not mutated");
});

test("refuse-publish exits 1 with the cause and the action that publishes the tarball", (t) => {
  const dir = packageDir(t, { name: "@scope/demo", version: "1.2.3" });
  const result = run(dir, "refuse-publish");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to publish the package directory.*source package\.json/);
  assert.match(
    result.stderr,
    /Action: .*npm pack -w @scope\/demo.*npm publish <dir>\/scope-demo-1\.2\.3\.tgz/,
  );
  assert.equal(result.stderr.trim().split("\n").length, 1, "one line, for the operator to act on");
  assert.match(publishDirectoryRefusal("demo", "0.0.1"), /<dir>\/demo-0\.0\.1\.tgz/);
});

test("packedManifest accepts a JavaScript bin outside src/, with or without a leading ./", () => {
  for (const bin of [{ demo: "./bin/demo.js" }, { demo: "bin/demo.js" }, "bin/demo.js"])
    assert.deepEqual(packedManifest({ ...source, bin }).bin, bin);
});

test("missingTargets lists bin and exports targets the tarball does not contain", () => {
  const files = ["bin/demo.js", "dist/core/a.js", "dist/core/a.d.ts", "package.json"];
  const packed = packedManifest(source);
  assert.deepEqual(missingTargets(packed, files), [
    "./dist/experimental/claude.d.ts",
    "./dist/experimental/claude.js",
  ]);
  assert.deepEqual(
    missingTargets(packed, [
      ...files,
      "dist/experimental/claude.js",
      "dist/experimental/claude.d.ts",
    ]),
    [],
  );
  // The 0.3.0 upload: bin and exports at the TypeScript source that the tarball does not ship.
  assert.deepEqual(
    missingTargets(
      { bin: { demo: "./src/cli/main.ts" }, exports: { "./core/*": "./src/core/*.ts" } },
      files,
    ),
    ["./src/cli/main.ts", "./src/core/*.ts"],
  );
  assert.deepEqual(missingTargets({ name: "demo", bin: "./bin/other.js" }, files), [
    "./bin/other.js",
  ]);
  assert.deepEqual(missingTargets({ name: "demo", bin: "bin/demo.js" }, files), []);
  // A wildcard needs at least one character, as node's subpath patterns do.
  assert.deepEqual(
    missingTargets({ exports: { "./core/*": "./dist/core/*.js" } }, ["dist/core/.js"]),
    ["./dist/core/*.js"],
  );
});

test("packedManifest refuses an exports map that is already in object form", () => {
  assert.throws(
    () => packedManifest({ exports: { ".": { default: "./dist/index.js" } } }),
    /must be a string in the source manifest/,
  );
});

function packageDir(t: { after(fn: () => void): void }, manifest: object): string {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-pack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

const run = (dir: string, step: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [SCRIPT, step], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

test("prepack refuses to run over a leftover backup and says how to restore", (t) => {
  const dir = packageDir(t, source);
  writeFileSync(join(dir, "package.json.pre-pack"), "{}\n");
  const before = readFileSync(join(dir, "package.json"), "utf8");
  const result = run(dir, "prepack");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to pack: package\.json\.pre-pack already exists/);
  assert.match(result.stderr, /mv package\.json\.pre-pack package\.json/);
  assert.equal(readFileSync(join(dir, "package.json"), "utf8"), before, "nothing was touched");
});

test("prepack creates a missing pack destination, relative to where npm was run (#232)", (t) => {
  const dir = packageDir(t, source); // no tsconfig.build.json, so tsc fails after the destination step
  const from = mkdtempSync(join(tmpdir(), "pelegate-pack-from-"));
  t.after(() => rmSync(from, { recursive: true, force: true }));
  const result = run(dir, "prepack", {
    npm_config_pack_destination: join("missing", "nested"),
    INIT_CWD: from,
  });
  assert.ok(existsSync(join(from, "missing", "nested")), result.stderr);
  assert.equal(existsSync(join(dir, "missing")), false, "not relative to the package directory");
});

test("prepack refuses an uncreatable pack destination before touching package.json (#232)", (t) => {
  const dir = packageDir(t, source);
  writeFileSync(join(dir, "blocker"), "a file, not a directory\n");
  const before = readFileSync(join(dir, "package.json"), "utf8");
  const result = run(dir, "prepack", {
    npm_config_pack_destination: join(dir, "blocker", "out"),
    INIT_CWD: dir,
  });
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Refusing to pack: the pack destination .*blocker\/out does not exist/,
  );
  assert.match(result.stderr, /Action: create the directory/);
  assert.doesNotMatch(result.stderr, /tsc failed/, "refused before the build");
  assert.equal(readFileSync(join(dir, "package.json"), "utf8"), before);
  assert.equal(existsSync(join(dir, "package.json.pre-pack")), false);
});

test("a failed build leaves package.json as it was and no backup", (t) => {
  const dir = packageDir(t, source); // no tsconfig.build.json, so tsc fails
  const before = readFileSync(join(dir, "package.json"), "utf8");
  const result = run(dir, "prepack");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tsc failed/);
  assert.equal(readFileSync(join(dir, "package.json"), "utf8"), before);
  assert.equal(existsSync(join(dir, "package.json.pre-pack")), false);
});

test("a successful prepack rewrites the manifest and postpack restores it byte for byte", (t) => {
  const dir = packageDir(t, { ...source, exports: { "./core/*": "./src/core/*.ts" } });
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  mkdirSync(join(dir, "src", "definitions", "agents"), { recursive: true });
  writeFileSync(join(dir, "src", "core", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "src", "definitions", "agents", "x.md"), "x\n");
  writeFileSync(
    join(dir, "tsconfig.build.json"),
    JSON.stringify({
      compilerOptions: { outDir: "dist", rootDir: "src", declaration: true, module: "NodeNext" },
      include: ["src"],
    }),
  );
  const before = readFileSync(join(dir, "package.json"), "utf8");
  const pre = run(dir, "prepack");
  assert.equal(pre.status, 0, pre.stderr);
  const packed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { bin: object };
  assert.deepEqual(packed.bin, { demo: "./bin/demo.js" });
  assert.ok(existsSync(join(dir, "dist", "core", "a.js")));
  assert.ok(existsSync(join(dir, "dist", "definitions", "agents", "x.md")), "assets are copied");
  // Interrupted here: a second prepack must refuse instead of backing up the rewritten file.
  assert.equal(run(dir, "prepack").status, 1);
  const post = run(dir, "postpack");
  assert.equal(post.status, 0, post.stderr);
  assert.equal(readFileSync(join(dir, "package.json"), "utf8"), before);
  assert.equal(existsSync(join(dir, "package.json.pre-pack")), false);
  assert.equal(existsSync(join(dir, "dist")), false, "dist is removed");
});

const CHECK = join(here, "..", "scripts", "check.mjs");

test("check stops at a leftover pack backup and prints the one recovery action", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pelegate-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "packages", "pelegate"), { recursive: true });
  // The state an interrupted pack leaves: a rewritten manifest and the backup, with the exports
  // pointing at dist/. Without the early stop, check would report a finding per import instead.
  writeFileSync(join(root, "packages", "pelegate", "package.json"), "{}\n");
  writeFileSync(join(root, "packages", "pelegate", "package.json.pre-pack"), "{}\n");
  const result = spawnSync(process.execPath, [CHECK, root], { encoding: "utf8" });
  assert.equal(result.status, 1);
  const lines = result.stderr.trim().split("\n");
  assert.equal(lines.length, 2, result.stderr);
  assert.match(
    lines[0]!,
    /^\[pack\] Action: the previous pack left .*package\.json\.pre-pack behind/,
  );
  assert.match(lines[0]!, /mv package\.json\.pre-pack package\.json/);
  assert.match(lines[1]!, /no other check was run/);
});

test("pendingBackups finds only packages that hold a backup", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pelegate-backups-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "packages", "a"), { recursive: true });
  mkdirSync(join(root, "packages", "b"), { recursive: true });
  assert.deepEqual(pendingBackups(root), []);
  writeFileSync(join(root, "packages", "b", "package.json.pre-pack"), "{}\n");
  assert.deepEqual(pendingBackups(root), [join(root, "packages", "b")]);
});
