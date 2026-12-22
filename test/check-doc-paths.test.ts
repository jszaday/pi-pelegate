import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkDocPaths, pathReference } from "../scripts/check-doc-paths.ts";
import { formatFinding } from "../scripts/check-util.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

function tree(files: Record<string, string>): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "pelegate-docpaths-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("doc paths: the real tree is clean", () => {
  assert.deepEqual(checkDocPaths(repo), []);
});

test("doc paths: a reference to a missing file is flagged with file:line and the fix", () => {
  const t = tree({
    "README.md": "# R\n\nSee `packages/a/src/moved.ts` for the code.\n",
    "packages/a/src/other.ts": "",
  });
  try {
    const findings = checkDocPaths(t.root);
    assert.equal(findings.length, 1);
    const text = formatFinding(findings[0]!, t.root);
    assert.match(text, /^README\.md:3:\d+: /);
    assert.match(text, /packages\/a\/src\/moved\.ts/);
    assert.match(text, /fix the path/);
  } finally {
    t.done();
  }
});

test("doc paths: every checked file type and a directory are flagged, on their own line after a fence", () => {
  const missing = [
    "a/b.ts",
    "a/b.mjs",
    "a/b.json",
    "a/b.md",
    "a/b.sh",
    "a/b.yml",
    "a/b.yaml",
    "a/b/",
  ];
  const t = tree({
    "README.md": ["```", "sample", "```", ...missing.map((path) => `\`${path}\``), ""].join("\n"),
  });
  try {
    assert.deepEqual(
      checkDocPaths(t.root).map((f) => [f.line, f.message.split(" ")[0]]),
      missing.map((path, i) => [i + 4, `\`${path}\``]),
    );
  } finally {
    t.done();
  }
});

test("doc paths: existing files and directories, package-relative paths and a :line suffix resolve", () => {
  const t = tree({
    "README.md": "`scripts/x.ts` `packages/a/` `store/m.ts:12` `docs/d.md#anchor` `./docs/d.md`\n",
    "scripts/x.ts": "",
    "packages/a/src/store/m.ts": "",
    "docs/d.md": "# d\n",
  });
  try {
    assert.deepEqual(checkDocPaths(t.root), []);
  } finally {
    t.done();
  }
});

test("doc paths: fenced blocks, URLs, placeholders, globs and bare names are not references", () => {
  const t = tree({
    "README.md": [
      "```",
      "`gone/in-fence.ts`",
      "```",
      "`https://example.com/a/b.ts` `src/<name>.ts` `src/*.ts` `state.json` `@scope/pkg` `a/b` `--flag=x/y.ts`",
      "",
    ].join("\n"),
  });
  try {
    assert.deepEqual(checkDocPaths(t.root), []);
  } finally {
    t.done();
  }
});

test("doc paths: changelogs are historical and not checked", () => {
  const t = tree({ "CHANGELOG.md": "- moved `old/place.ts`\n" });
  try {
    assert.deepEqual(checkDocPaths(t.root), []);
  } finally {
    t.done();
  }
});

test("doc paths: pathReference keeps a directory with a trailing slash and drops prose", () => {
  assert.equal(pathReference("docs/"), "docs/");
  assert.equal(pathReference("npm run check"), undefined);
  assert.equal(pathReference("a/b.ts:3:4"), "a/b.ts");
});
