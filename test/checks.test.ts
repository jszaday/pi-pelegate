import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkLayers } from "../scripts/check-layers.ts";
import { checkLiterals } from "../scripts/check-literals.ts";
import { checkTodos } from "../scripts/check-todos.ts";
import { formatFinding } from "../scripts/check-util.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "fixtures", "checks");
const repoSrc = join(here, "..", "src");

const messages = (fs: { message: string }[]) => fs.map((f) => f.message).join("\n");

test("literals: real src/ is clean", () => {
  assert.deepEqual(checkLiterals(repoSrc), []);
});

test("literals: bad fixture is flagged with file:line:col and a fix hint", () => {
  const findings = checkLiterals(join(fixtures, "literals", "bad", "src"));
  assert.deepEqual(
    findings.map((f) => f.line),
    [1, 2, 3, 3, 4, 5],
  );
  const text = messages(findings);
  assert.match(text, /numeric literal 42/);
  assert.match(text, /numeric literal 1500/);
  assert.match(text, /numeric literal 10/);
  assert.match(text, /Number\(\)/);
  assert.match(text, /parseInt\(\)/);
  assert.match(text, /unary \+/);
  assert.match(text, /src\/settings\//);
  assert.match(
    formatFinding(findings[0]!, here),
    /^fixtures\/checks\/literals\/bad\/src\/a\.ts:1:\d+: /,
  );
});

test("literals: 0, 1, -1, annotated protocol constants and src/settings/** pass", () => {
  assert.deepEqual(checkLiterals(join(fixtures, "literals", "ok", "src")), []);
});

test("literals: an annotation with an empty reason does not exempt", () => {
  const findings = checkLiterals(join(fixtures, "literals", "empty-reason", "src"));
  assert.equal(findings.length, 1);
  assert.match(findings[0]!.message, /numeric literal 32/);
});

test("literals: *.test.ts files are exempt", () => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-checks-"));
  try {
    writeFileSync(join(dir, "a.test.ts"), "export const x = 99;\n");
    assert.deepEqual(checkLiterals(dir), []);
    writeFileSync(join(dir, "a.ts"), "export const x = 99;\n");
    assert.equal(checkLiterals(dir).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const layerFixture = (name: string) => checkLayers(join(fixtures, "layers", name, "src"));

test("layers: real src/ is clean", () => {
  assert.deepEqual(checkLayers(repoSrc), []);
});

test("layers: every legal edge passes (tools type-only pi, ports type-only, adapters env, roots anything, tests exempt)", () => {
  assert.deepEqual(layerFixture("ok"), []);
});

test("layers: core -> backend fails", () => {
  const f = layerFixture("core-backend");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /forbidden import: layer "core" -> "backend"/);
  assert.match(f[0]!.message, /ports/);
});

test("layers: tools -> store fails", () => {
  const f = layerFixture("tools-store");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /layer "tools" -> "store"/);
});

test("layers: presentation -> store fails", () => {
  const f = layerFixture("presentation-store");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /layer "presentation" -> "store"/);
});

test("layers: kinds -> store fails", () => {
  const f = layerFixture("kinds-store");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /layer "kinds" -> "store"/);
});

test("layers: core -> node:fs fails", () => {
  const f = layerFixture("core-node");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /"node:fs" imported in layer "core"/);
});

test("layers: value imports and runtime code in ports fail", () => {
  const text = messages(layerFixture("ports-value"));
  assert.match(text, /only as a type/);
  assert.match(text, /runtime code \(ExportNamedDeclaration\) in types-only layer "ports"/);
});

test("layers: PORT_VALUE_ALLOWLIST permits a constant table in ports", async () => {
  const config = await import("../scripts/layers.config.ts");
  const findings = checkLayers(join(fixtures, "layers", "ports-value", "src"), {
    ...config,
    PORT_VALUE_ALLOWLIST: ["ports/table.ts"],
  });
  assert.doesNotMatch(messages(findings), /table\.ts|ExportNamedDeclaration/);
  assert.equal(findings.length, 1);
});

test("layers: an unclassified file fails", () => {
  const f = layerFixture("unclassified");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /not in any layer/);
  assert.match(f[0]!.message, /layers\.config\.ts/);
});

test("layers: src importing test/ code fails", () => {
  const f = layerFixture("src-imports-test");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /src imports test code/);
});

test("layers: process.env outside adapters and roots fails", () => {
  const f = layerFixture("env-leak");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /process\.env read in layer "core"/);
});

for (const form of ["destructure", "computed", "globalthis", "require", "import-process"]) {
  test(`layers: process.env via ${form} outside adapters and roots fails`, () => {
    const f = layerFixture(`env-${form}`);
    assert.equal(f.length, 1, JSON.stringify(f));
    assert.match(f[0]!.message, /process\.env|process module/);
    assert.match(f[0]!.message, /layer "store"/);
  });
}

test("layers: value import of pi from tools fails", () => {
  const f = layerFixture("pi-value");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /use `import type`/);
});

test("layers: settings may not import pi even as a type", () => {
  const f = layerFixture("settings-pi");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /pi package/);
});

test("layers: non-literal dynamic import is reported", () => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-checks-"));
  try {
    mkdirSync(join(dir, "core"));
    writeFileSync(join(dir, "core", "a.ts"), "export const f = (p: string) => import(p);\n");
    assert.match(messages(checkLayers(dir)), /non-literal specifier/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The marker is assembled so this file carries no tag of its own.
const MARK = ["TO", "DO"].join("");

function todoRepo(t: { after(fn: () => void): void }, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "pelegate-todos-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test("todos: the real repository has only issue-numbered tags and no ledger file", () => {
  assert.deepEqual(checkTodos(join(here, "..")), []);
});

test("todos: issue-numbered tags pass", (t) => {
  const root = todoRepo(t, {
    "src/a.ts": `// ${MARK}(#12) P3: fine\n`,
    "scripts/b.mjs": `// ${MARK}(#7)\n`,
    "test/c.test.ts": `test.todo("${MARK}(#345)");\n`,
  });
  assert.deepEqual(checkTodos(root), []);
});

test("todos: word tags, empty and non-numeric references are flagged", (t) => {
  const root = todoRepo(t, {
    "src/a.ts": `// ${MARK}(#12) fine\n// ${MARK}(some-tag) P3: word tag\n`,
    "scripts/b.mjs": `// ${MARK}() empty\n// ${MARK}(#abc) not a number\n// ${MARK}(#12x) trailing text\n`,
    "test/c.test.ts": `test.todo("${MARK}(12)");\n`,
  });
  const findings = checkTodos(root);
  const text = messages(findings);
  assert.equal(findings.length, 5, text);
  assert.match(text, /\(some-tag\) is not a tracked tag: file a GitHub issue/);
  assert.match(formatFinding(findings[0]!, root), /^src\/a\.ts:2:\d+: /);
});

test("todos: a leftover ledger file is flagged", (t) => {
  const root = todoRepo(t, {
    [`${MARK}.md`]: "# ledger\n",
    "src/a.ts": "export {};\n",
  });
  const findings = checkTodos(root);
  assert.equal(findings.length, 1, messages(findings));
  assert.match(messages(findings), /\.md is retired: file each deferred item as a GitHub issue/);
});
