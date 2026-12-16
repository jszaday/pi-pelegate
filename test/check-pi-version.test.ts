import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkPiVersionClaims, pinnedPiVersion } from "../scripts/check-pi-version.ts";
import { formatFinding } from "../scripts/check-util.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

function lock(version: string | undefined): string {
  const packages: Record<string, unknown> = { "": {} };
  if (version) packages["node_modules/@earendil-works/pi-coding-agent"] = { version };
  return JSON.stringify({ packages });
}

function tree(files: Record<string, string>): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "pelegate-piversion-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("pi version: the real tree's claims match the lockfile", () => {
  assert.match(pinnedPiVersion(repo) ?? "", /^\d+\.\d+\.\d+/);
  assert.deepEqual(checkPiVersionClaims(repo), []);
});

test("pi version: a README naming another version is flagged with the pinned one", () => {
  const t = tree({
    "package-lock.json": lock("1.10.0"),
    "README.md": "# R\n\n- pi. The tests and smoke runs use pi 1.9.0; older is not tested.\n",
  });
  try {
    const findings = checkPiVersionClaims(t.root);
    assert.equal(findings.length, 1);
    const text = formatFinding(findings[0]!, t.root);
    assert.match(text, /^README\.md:3:\d+: /);
    assert.match(text, /pi 1\.9\.0/);
    assert.match(text, /pins @earendil-works\/pi-coding-agent 1\.10\.0/);
    assert.match(text, /change the claim to 1\.10\.0/);
  } finally {
    t.done();
  }
});

test("pi version: a matching claim, a requirement and a released changelog section pass", () => {
  const t = tree({
    "package-lock.json": lock("1.10.0"),
    "README.md": "Tested with pi 1.10.0. Requires pi 1.8.0 or newer.\n",
    "CHANGELOG.md":
      "## [Unreleased]\n\n- Tests use pi 1.10.0.\n\n## [0.1.0]\n\n- Tested against pi 1.5.0.\n",
  });
  try {
    assert.deepEqual(checkPiVersionClaims(t.root), []);
  } finally {
    t.done();
  }
});

test("pi version: the Unreleased changelog section is checked", () => {
  const t = tree({
    "package-lock.json": lock("1.10.0"),
    "CHANGELOG.md": "## [Unreleased]\n\n- Tested against pi 1.9.0.\n\n## [0.1.0]\n",
  });
  try {
    const findings = checkPiVersionClaims(t.root);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]!.line, 3);
  } finally {
    t.done();
  }
});

test("pi version: a tree without a lockfile has no pinned version to compare", () => {
  const t = tree({ "README.md": "Tested with pi 1.9.0.\n" });
  try {
    assert.deepEqual(checkPiVersionClaims(t.root), []);
  } finally {
    t.done();
  }
});

test("pi version: a lockfile without the pi entry is reported, not skipped", () => {
  const t = tree({ "package-lock.json": lock(undefined), "README.md": "Tested with pi 1.10.0.\n" });
  try {
    const findings = checkPiVersionClaims(t.root);
    assert.equal(findings.length, 1);
    assert.match(findings[0]!.message, /no @earendil-works\/pi-coding-agent entry/);
  } finally {
    t.done();
  }
});
