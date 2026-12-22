import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkLayers, classify, type LayersConfig } from "../scripts/check-layers.ts";
import { checkLiterals } from "../scripts/check-literals.ts";
import { checkTodos } from "../scripts/check-todos.ts";
import { formatFinding } from "../scripts/check-util.ts";
import type { LayerRule } from "../scripts/layers.config.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "fixtures", "checks");
const packages = ["pelegate", "pi-pelegate"];
const packageSrc = (pkg: string) => join(here, "..", "packages", pkg, "src");

const messages = (fs: { message: string }[]) => fs.map((f) => f.message).join("\n");

function tempTree(t: { after(fn: () => void): void }, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "pelegate-checks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** Exactly the expected findings, in order; `what` names the case. */
function assertFindings(found: { message: string }[], expected: RegExp[], what: string): void {
  assert.equal(found.length, expected.length, `${what}\n${messages(found)}`);
  expected.forEach((re, i) => assert.match(found[i]!.message, re, what));
}

test("literals: the real packages are clean", () => {
  for (const pkg of packages) assert.deepEqual(checkLiterals(packageSrc(pkg)), [], pkg);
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

test("literals: each rule flags its own violation and nothing next to it", (t) => {
  const cases: [path: string, source: string, expected?: RegExp][] = [
    ["a.ts", "export const x = 2;", /numeric literal 2;/],
    ["a.ts", "export const x = 9;", /numeric literal 9;/],
    ["a.ts", "export const x = 0.5;", /numeric literal 0\.5;/],
    ["a.ts", "export const x = 42n;", /numeric literal 42n;/],
    ["a.ts", 'export const x = parseFloat("5");', /via parseFloat\(\)/],
    ["a.ts", 'export const x = Number.parseInt("5");', /via parseInt\(\)/],
    ["a.ts", 'export const x = new Number("5");', /via Number\(\)/],
    ["a.ts", "export const x = Number(`5`);", /via Number\(\)/],
    ["a.ts", "export const f = (s: string) => Number(s);"],
    // The annotation exempts its own line only.
    ["a.ts", "// pelegate-protocol: a reason\nexport const x = 5;", /numeric literal 5;/],
    ["a.ts", "export const = 1;", /parse error/],
    // Only src/settings/ is exempt, not every path that mentions settings.
    ["core/settings/a.ts", "export const x = 5;", /numeric literal 5;/],
  ];
  const root = tempTree(
    t,
    Object.fromEntries(cases.map(([path, source], i) => [`${i}/${path}`, source])),
  );
  cases.forEach(([, source, expected], i) =>
    assertFindings(checkLiterals(join(root, String(i))), expected ? [expected] : [], source),
  );
});

const layerFixture = (name: string, pkg = "pelegate") =>
  checkLayers(join(fixtures, "layers", name, "src"), undefined, { pkg });

test("layers: the real packages are clean", () => {
  for (const pkg of packages)
    assert.deepEqual(checkLayers(packageSrc(pkg), undefined, { pkg }), [], pkg);
});

test("layers: every legal edge passes (ports type-only, adapters env, tests exempt)", () => {
  assert.deepEqual(layerFixture("ok"), []);
});

test("layers: pi-pelegate may use pi, env and pelegate's exported subpaths, statically and dynamically", () => {
  assert.deepEqual(layerFixture("ok-pi", "pi-pelegate"), []);
});

test("layers: pelegate importing pi-pelegate fails the package boundary", () => {
  const f = layerFixture("pelegate-imports-pi");
  assert.equal(f.length, 1, JSON.stringify(f));
  assert.match(f[0]!.message, /package boundary: pelegate may not import "@jszaday\/pi-pelegate/);
});

test("layers: a pelegate layer file importing pi fails, even as a type", () => {
  const f = layerFixture("settings-pi");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /pi package/);
});

test("layers: pi-pelegate importing a subpath pelegate does not export fails", () => {
  const f = layerFixture("pi-undeclared-subpath", "pi-pelegate");
  assert.equal(f.length, 1, JSON.stringify(f));
  assert.match(
    f[0]!.message,
    /"@jszaday\/pelegate\/nope\/secret" is not in the exports of pelegate/,
  );
});

test("layers: the layer edges hold across the package boundary (commands -> store fails)", () => {
  const f = layerFixture("pi-commands-store", "pi-pelegate");
  assert.equal(f.length, 1, JSON.stringify(f));
  assert.match(f[0]!.message, /layer "commands" -> "store"/);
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

test("layers: main.ts is the only CLI file that may read process.env", async () => {
  const { LAYER_RULES } = await import("../scripts/layers.config.ts");
  const cli = join(here, "..", "packages", "pelegate", "src", "cli");
  const readers = readdirSync(cli).filter(
    (file) => !file.endsWith(".test.ts") && LAYER_RULES[classify(`cli/${file}`)!]!.env,
  );
  assert.deepEqual(readers, ["main.ts"]);
});

test("layers: tools may not import pi at all", () => {
  const f = layerFixture("pi-value");
  assert.equal(f.length, 1);
  assert.match(f[0]!.message, /import of pi package "@earendil-works\/pi-ai" in layer "tools"/);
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

// A made-up table, so these cases test the rules and not the policy in layers.config.ts.
const closed: LayerRule = {
  imports: [],
  node: false,
  pi: "none",
  typebox: "none",
  env: false,
  otherPackages: false,
};
const madeUpTable: LayersConfig = {
  PACKAGES: { a: { npmName: "@x/a" }, b: { npmName: "@x/b" } },
  PACKAGE_DEPS: { a: ["b"], b: [] },
  LAYER_PATHS: {
    strict: ["a/strict/"],
    typed: ["a/typed/"],
    types: ["a/types/"],
    low: ["a/low/", "b/low/"],
    secret: ["a/secret/", "b/secret/"],
    ruleless: ["a/ruleless/"],
  },
  LAYER_RULES: {
    strict: { ...closed, imports: ["low"] },
    typed: { ...closed, typeImports: ["low"], pi: "type", typebox: "type" },
    types: { ...closed, imports: ["low"], node: true, typesOnly: true },
    low: { ...closed, node: true },
    secret: closed,
  },
  PORT_VALUE_ALLOWLIST: [],
  PI_PACKAGES: ["@pi/"],
  TYPEBOX_PACKAGES: ["typebox"],
  TEST_ONLY_DIRS: ["test"],
};

test("layers: each rule flags its own violation and nothing next to it", (t) => {
  const secret = /forbidden import: layer "strict" -> "secret"/;
  const typeOnly = /may import layer "low" only as a type/;
  const env = /process\.env (read|destructured) in layer "low"/;
  const cases: [layer: string, source: string, ...expected: RegExp[]][] = [
    // Inline type imports: visited, and judged as type-only.
    ["strict", 'export type A = import("../secret/x.ts").A;', secret],
    ["strict", 'export type A = typeof import("../secret/x.ts");', secret],
    ["strict", 'export let a: import("@pi/ai").Model[];', /import of pi package "@pi\/ai"/],
    ["typed", 'export type A = import("../low/x.ts").A | typeof import("typebox");'],
    ["strict", 'import type a = require("../secret/x.ts");', secret],
    ["typed", 'import type a = require("../low/x.ts");'],
    // Re-exports are imports.
    ["strict", 'export { a } from "../secret/x.ts";', secret],
    ["strict", 'export * from "../secret/x.ts";', secret],
    // What counts as type-only.
    ["typed", 'export type * from "../low/x.ts";'],
    ["typed", 'export * from "../low/x.ts";', typeOnly],
    ["typed", 'import { type A, b } from "../low/x.ts";', typeOnly],
    ["typed", 'import "../low/x.ts";', typeOnly],
    ["typed", 'export const f = () => import("../low/x.ts");', typeOnly],
    ["typed", 'import { Type } from "typebox";', /value import of "typebox"/],
    ["typed", 'import { m } from "@pi/ai";', /value import of pi package/],
    ["types", 'import { a } from "../low/x.ts";', /value import of "\.\.\/low\/x\.ts"/],
    ["types", 'import fs from "node:fs";', /value import of "node:fs"/],
    ["types", 'export * from "../low/x.ts";', /runtime code \(ExportAll/, /value import/],
    // Bare specifiers.
    ["strict", 'import type { T } from "typebox";', /may not depend on typebox/],
    ["strict", 'import x from "lodash";', /third-party packages/],
    ["strict", 'import fs from "fs/promises";', /node:\* is allowed only in types, low/],
    // Environment reads.
    ["low", 'import { env } from "process";', /process module exposes env/],
    ["low", "export const x = global.process.env.X;", env],
    ["low", "export const x = self.process.env.X;", env],
    ["low", "export const x = process[`env`].X;", env],
    ["low", "export const { [`env`]: x } = process;", env],
    // Other workspace packages.
    ["strict", 'import "@x/b/low/x";'],
    ["strict", 'import "@x/b/low/deep/x";', secret],
    ["strict", 'import "@x/b/testing/fake";', /outside b's src\//],
    ["strict", 'import "@x/a/low/x";', /importing itself by name/],
    // Files the table or the parser cannot place.
    ["strict", 'import "../../other/x.ts";', /escapes the src\/ of package a/],
    ["strict", 'import "../nowhere/x.ts";', /targets a file in no layer/],
    ["ruleless", "export {};", /"ruleless" has no entry in LAYER_RULES/],
    ["strict", "export const = 1;", /parse error/],
  ];
  const file = (layer: string, i: number) => join("packages", "a", "src", layer, `${i}.ts`);
  const root = tempTree(t, {
    ...Object.fromEntries(cases.map(([layer, source], i) => [file(layer, i), source])),
    // The longer prefix is listed last: it must win by length, not by order.
    "packages/b/package.json": JSON.stringify({
      exports: {
        "./low/*": "./src/low/*.ts",
        "./low/deep/*": "./src/secret/*.ts",
        "./testing/*": "./test/support/*.ts",
      },
    }),
  });
  const findings = checkLayers(join(root, "packages", "a", "src"), madeUpTable, {
    pkg: "a",
    repoRoot: root,
  });
  cases.forEach(([layer, source, ...expected], i) => {
    const path = join(root, file(layer, i));
    assertFindings(
      findings.filter((f) => f.file === path),
      expected,
      `${layer}: ${source}`,
    );
  });
});

// The marker is assembled so this file carries no tag of its own.
const MARK = ["TO", "DO"].join("");

test("todos: the real repository has only issue-numbered tags and no ledger file", () => {
  assert.deepEqual(checkTodos(join(here, "..")), []);
});

test("todos: issue-numbered tags pass", (t) => {
  const root = tempTree(t, {
    "packages/p/src/a.ts": `// ${MARK}(#12) P3: fine\n`,
    "scripts/b.mjs": `// ${MARK}(#7)\n`,
    "test/c.test.ts": `test.todo("${MARK}(#345)");\n`,
    // Installed and built code is not ours to tag.
    "packages/p/node_modules/dep/a.ts": `// ${MARK}(someone)\n`,
    "packages/p/dist/a.mjs": `// ${MARK}(someone)\n`,
  });
  assert.deepEqual(checkTodos(root), []);
});

test("todos: word tags, empty and non-numeric references are flagged", (t) => {
  const root = tempTree(t, {
    "packages/p/src/a.ts": `// ${MARK}(#12) fine\n// ${MARK}(some-tag) P3: word tag\n`,
    "scripts/b.mjs": `// ${MARK}() empty\n// ${MARK}(#abc) not a number\n// ${MARK}(#12x) trailing text\n`,
    "test/c.test.ts": `test.todo("${MARK}(12)");\n`,
  });
  const findings = checkTodos(root);
  const text = messages(findings);
  assert.equal(findings.length, 5, text);
  assert.match(text, /\(some-tag\) is not a tracked tag: file a GitHub issue/);
  assert.match(formatFinding(findings[0]!, root), /^packages\/p\/src\/a\.ts:2:\d+: /);
});

test("todos: a leftover ledger file is flagged", (t) => {
  const root = tempTree(t, {
    [`${MARK}.md`]: "# ledger\n",
    "packages/p/src/a.ts": "export {};\n",
  });
  const findings = checkTodos(root);
  assert.equal(findings.length, 1, messages(findings));
  assert.match(messages(findings), /\.md is retired: file each deferred item as a GitHub issue/);
});
