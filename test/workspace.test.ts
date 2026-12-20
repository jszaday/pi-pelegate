import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { format } from "oxfmt";
import { SEMVER, checkWorkspace, sync, withVersion } from "../scripts/version-sync.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

/** A copy of the manifests and license files the check reads, to break on purpose. */
function copyOfWorkspace(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), "pelegate-workspace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of ["package.json", "LICENSE", "NOTICE", "CHANGELOG.md"])
    cpSync(join(repo, file), join(root, file));
  for (const pkg of ["pelegate", "pi-pelegate"]) {
    mkdirSync(join(root, "packages", pkg), { recursive: true });
    for (const file of ["package.json", "LICENSE", "NOTICE", "CHANGELOG.md", "README.md"])
      cpSync(join(repo, "packages", pkg, file), join(root, "packages", pkg, file));
  }
  const plugin = join("packages", "pelegate", "claude-plugin", ".claude-plugin");
  mkdirSync(join(root, plugin), { recursive: true });
  cpSync(join(repo, plugin, "plugin.json"), join(root, plugin, "plugin.json"));
  return root;
}

const edit = (path: string, change: (manifest: Record<string, any>) => void) => {
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
  change(manifest);
  writeFileSync(path, JSON.stringify(manifest, null, 2));
};

test("workspace: the real repository has lockstep versions, an exact pin and matching license files", () => {
  assert.deepEqual(checkWorkspace(repo), []);
});

test("workspace: a package version that differs from the root is flagged with the fix", (t) => {
  const root = copyOfWorkspace(t);
  edit(join(root, "packages", "pelegate", "package.json"), (m) => (m.version = "9.9.9"));
  const findings = checkWorkspace(root);
  assert.equal(findings.length, 1, JSON.stringify(findings));
  assert.match(findings[0]!.message, /version 9\.9\.9 differs from the root's .*version:sync/);
});

test("workspace: a loose or stale pelegate pin in pi-pelegate is flagged", (t) => {
  const root = copyOfWorkspace(t);
  edit(
    join(root, "packages", "pi-pelegate", "package.json"),
    (m) => (m.dependencies["@jszaday/pelegate"] = "^0.1.0"),
  );
  const findings = checkWorkspace(root);
  assert.equal(findings.length, 1, JSON.stringify(findings));
  assert.match(findings[0]!.message, /dependency @jszaday\/pelegate is \^0\.1\.0, not exactly/);
});

test("workspace: a Claude Code plugin manifest at another version is flagged", (t) => {
  const root = copyOfWorkspace(t);
  edit(
    join(root, "packages", "pelegate", "claude-plugin", ".claude-plugin", "plugin.json"),
    (m) => (m.version = "0.1.0"),
  );
  const findings = checkWorkspace(root);
  assert.equal(findings.length, 1, JSON.stringify(findings));
  assert.match(findings[0]!.message, /version 0\.1\.0 differs from the root's .*version:sync/);
});

test("workspace: version:sync accepts releases, prereleases and build metadata, and rejects the rest", () => {
  for (const ok of ["1.2.3", "1.2.3-rc.1", "1.2.3+ci.123", "1.2.3-rc.1+build.5"])
    assert.match(ok, SEMVER, ok);
  for (const bad of ["1.2", "v1.2.3", "1.2.3+", "1.2.3-", "1.2.3 "])
    assert.doesNotMatch(bad, SEMVER, bad);
});

/** Every file `sync` writes, relative to the workspace root. */
const SYNCED = [
  "package.json",
  ...["pelegate", "pi-pelegate"].flatMap((pkg) => [
    join("packages", pkg, "package.json"),
    join("packages", pkg, "CHANGELOG.md"),
  ]),
  join("packages", "pelegate", "claude-plugin", ".claude-plugin", "plugin.json"),
];

const snapshot = (root: string) =>
  new Map(SYNCED.map((file) => [file, readFileSync(join(root, file), "utf8")]));

test("workspace: version:sync to the current version leaves every file it writes byte-identical", (t) => {
  const root = copyOfWorkspace(t);
  const before = snapshot(root);
  const version = (JSON.parse(before.get("package.json")!) as { version: string }).version;
  sync(root, version);
  assert.deepEqual(snapshot(root), before);
});

test("workspace: version:sync to a new version writes files the formatter accepts as they are (#165)", async (t) => {
  const root = copyOfWorkspace(t);
  sync(root, "9.8.7-rc.1");
  assert.deepEqual(checkWorkspace(root), []);
  // The repository's formatter options, so this agrees with `npm run format:check`; the keys that
  // choose files rather than style are not format options.
  const {
    $schema: _schema,
    ignorePatterns: _ignore,
    ...options
  } = JSON.parse(readFileSync(join(repo, ".oxfmtrc.json"), "utf8")) as Record<string, unknown>;
  for (const [file, text] of snapshot(root)) {
    const formatted = await format(file, text, options);
    assert.deepEqual(formatted.errors, [], file);
    assert.equal(formatted.code, text, `${file} is not in the formatter's style after the sync`);
  }
});

test("workspace: version:sync refuses a manifest whose first version key is not the top-level one", () => {
  const nested = `{ "engines": { "version": "1" }, "version": "0.1.0" }\n`;
  assert.throws(() => withVersion("plugin.json", nested, "0.2.0"), /plugin\.json: .*Action:/);
  assert.throws(() => withVersion("plugin.json", `{ "name": "x" }\n`, "0.2.0"), /Action:/);
  assert.equal(
    withVersion("plugin.json", `{ "version": "0.1.0", "tags": ["a"] }\n`, "0.2.0"),
    `{ "version": "0.2.0", "tags": ["a"] }\n`,
  );
});

test("workspace: version:sync names the file and the cause when a manifest is unreadable or not a manifest", () => {
  const refuses = (text: string, cause: RegExp) =>
    assert.throws(
      () => withVersion("plugin.json", text, "0.2.0"),
      (error: Error) => {
        assert.match(error.message, /^plugin\.json: /);
        assert.match(error.message, cause);
        assert.match(error.message, /Action: /);
        assert.ok(!(error instanceof SyntaxError), "must not be the bare JSON.parse error");
        return true;
      },
      text,
    );
  refuses("{ not json", /is not valid JSON/);
  refuses("", /is not valid JSON/);
  refuses(String.fromCharCode(0xfeff) + `{ "version": "0.1.0" }\n`, /byte order mark/);
  refuses("[]\n", /must be a JSON object.*an array/);
  refuses("null\n", /must be a JSON object.*null/);
  refuses(`{ "version": 1 }\n`, /"version" is not a string/);
  refuses(`{ "name": "x" }\n`, /"version" is missing/);
});

test("workspace: version:sync leaves every file unchanged if the plugin manifest cannot be edited", (t) => {
  const root = copyOfWorkspace(t);
  const plugin = join(
    root,
    "packages",
    "pelegate",
    "claude-plugin",
    ".claude-plugin",
    "plugin.json",
  );
  writeFileSync(plugin, `{ "engines": { "version": "1" }, "version": "0.1.0" }\n`);
  writeFileSync(join(root, "CHANGELOG.md"), "new changelog\n");
  const before = snapshot(root);
  assert.throws(() => sync(root, "9.8.7"), /plugin\.json: .*Action:/);
  assert.deepEqual(snapshot(root), before);
});

test("workspace: a license file that drifted from the root copy is flagged", (t) => {
  const root = copyOfWorkspace(t);
  writeFileSync(join(root, "packages", "pelegate", "NOTICE"), "changed\n");
  const findings = checkWorkspace(root);
  assert.equal(findings.length, 1, JSON.stringify(findings));
  assert.match(findings[0]!.message, /NOTICE is missing or differs from the root's/);
});

test("workspace: a changelog copy that drifted from the root is flagged", (t) => {
  const root = copyOfWorkspace(t);
  writeFileSync(join(root, "packages", "pi-pelegate", "CHANGELOG.md"), "stale\n");
  const findings = checkWorkspace(root);
  assert.equal(findings.length, 1, JSON.stringify(findings));
  assert.match(findings[0]!.message, /CHANGELOG\.md is missing or differs from the root's/);
});

test("workspace: a package without its own README is flagged", (t) => {
  const root = copyOfWorkspace(t);
  rmSync(join(root, "packages", "pelegate", "README.md"));
  const findings = checkWorkspace(root);
  assert.equal(findings.length, 1, JSON.stringify(findings));
  assert.match(findings[0]!.message, /README\.md is missing; the npm package page shows it/);
});

test("the root pi manifest points into pi-pelegate and every path exists (a root without it installs and loads nothing)", () => {
  const root = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as {
    pi?: { extensions?: string[]; skills?: string[] };
  };
  const own = JSON.parse(
    readFileSync(join(repo, "packages", "pi-pelegate", "package.json"), "utf8"),
  ) as {
    pi?: { extensions?: string[]; skills?: string[] };
  };
  const prefixed = (paths: string[] = []) =>
    paths.map((p) => `./packages/pi-pelegate/${p.slice(2)}`);
  assert.deepEqual(root.pi?.extensions, prefixed(own.pi?.extensions));
  assert.deepEqual(root.pi?.skills, prefixed(own.pi?.skills));
  for (const path of [...(root.pi?.extensions ?? []), ...(root.pi?.skills ?? [])])
    assert.ok(existsSync(join(repo, path)), path);
});

test("check.mjs given a root validates package imports against that root's manifests, not the checkout's", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pelegate-check-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(repo, "package.json"), join(root, "package.json"));
  for (const pkg of ["pelegate", "pi-pelegate"]) {
    mkdirSync(join(root, "packages", pkg), { recursive: true });
    symlinkSync(join(repo, "packages", pkg, "src"), join(root, "packages", pkg, "src"));
    cpSync(
      join(repo, "packages", pkg, "package.json"),
      join(root, "packages", pkg, "package.json"),
    );
  }
  // The temporary tree publishes nothing from pelegate, so every pi-pelegate import of it is out of bounds.
  edit(join(root, "packages", "pelegate", "package.json"), (m) => (m.exports = {}));
  const run = spawnSync(process.execPath, [join(repo, "scripts", "check.mjs"), root], {
    encoding: "utf8",
  });
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /\[layers\] .* is not in the exports of pelegate/);
});
