import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkLayers, classify, type LayersConfig } from "../scripts/check-layers.ts";
import { checkLiterals } from "../scripts/check-literals.ts";
import {
  applyRatchet,
  baselineGrowth,
  checkTiming,
  scanTiming,
  refreshedBaseline,
  scanTimingSource,
  shrunkBaseline,
} from "../scripts/check-timing.ts";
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

const timingFixture = (name: string) => join(fixtures, "timing", name);

test("timing: the real repository matches its baseline", () => {
  // Growth against the merge base needs git history; the check itself reads it (checks.test.ts covers the logic).
  assert.deepEqual(
    checkTiming(join(here, ".."), { unavailable: "test" }, () => {}),
    [],
  );
});

test("timing: bad fixture flags each real-time form with file:line:col and a fix hint", () => {
  const findings = scanTiming(timingFixture("bad"));
  const byFile = (name: string) => findings.filter((f) => f.file.endsWith(name)).map((f) => f.line);
  assert.deepEqual(byFile("a.test.ts"), [1, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17]);
  assert.deepEqual(byFile("b.ts"), [3, 4]);
  // Wall-clock operands of comparisons, destructured and dynamically loaded timers, Atomics.wait timeouts.
  assert.deepEqual(byFile("patterns.test.ts"), [2, 3, 4, 5, 6, 8, 10, 12, 14, 15, 17, 18]);
  // Date.now() minus a variable, a variable minus Date.now(), a lowercase or non-constant operand, comparisons
  // and performance.now() are flagged; line 9 (Date.now() - HOUR < deadline2) is exempt: a constant backdate.
  assert.deepEqual(byFile("backdate.test.ts"), [4, 5, 6, 7, 8, 10, 11, 12]);
  // A timers/promises setTimeout import replaces the global one, so its delay is the first argument.
  assert.deepEqual(byFile("promise-set-timeout.test.ts"), [2]);
  // A pseudo-annotation inside a string literal exempts nothing.
  assert.deepEqual(byFile("string-annotation.test.ts"), [1]);
  // Child-process fixtures under src/ and test-workers/ are test code.
  assert.deepEqual(byFile("host.fixture.ts"), [1]);
  assert.deepEqual(byFile("test-workers/worker.ts"), [1]);
  const text = messages(findings);
  assert.match(text, /Date\.now\(\) in a comparison/);
  assert.match(text, /new Date\(\)\.getTime\(\) in a subtraction/);
  assert.match(text, /new Date\(\)\.getTime\(\) in a comparison/);
  assert.match(text, /Atomics\.wait\(\) sleeps on real time/);
  assert.match(text, /timers setTimeout\(\) sleeps/);
  assert.match(text, /setTimeout\(\) sleeps on real time/);
  assert.match(text, /setInterval\(\) sleeps on real time/);
  assert.match(text, /timers\/promises setTimeout\(\)/);
  assert.match(text, /scheduler\.wait\(\)/);
  assert.match(text, /performance\.now\(\) reads real elapsed time/);
  assert.match(text, /process\.hrtime\.bigint\(\)/);
  assert.match(text, /Date\.now\(\) in a subtraction/);
  assert.match(text, /createNodeClock imported/);
  assert.match(text, /createNodeClock\(\) called/);
  assert.match(text, /fake-clock\.ts/);
  assert.match(text, /support\/wait\.ts/);
  assert.match(text, /pelegate-real-time: <reason>/);
  assert.match(
    formatFinding(
      findings.find((f) => f.file.endsWith("bad/test/a.test.ts"))!,
      here,
    ),
    /^fixtures\/checks\/timing\/bad\/test\/a\.test\.ts:1:\d+: /,
  );
});

test("timing: annotated sites, wrapped statements, plain timestamps, delay 0 and fakes pass; test/fixtures is skipped", () => {
  assert.deepEqual(scanTiming(timingFixture("ok")), []);
});

test("timing: the ok fixture fails once its annotations are removed (negative control)", () => {
  const okFile = join(timingFixture("ok"), "test", "a.test.ts");
  const source = readFileSync(okFile, "utf8");
  assert.deepEqual(scanTimingSource(okFile, source), []);
  const stripped = source.replace(/\/\/ pelegate-real-time:[^\n]*/g, "");
  assert.equal(scanTimingSource(okFile, stripped).length, 4);
});

test("timing: the ok patterns fixture fails once its annotations are removed (negative control)", () => {
  const okFile = join(timingFixture("ok"), "test", "patterns.test.ts");
  const source = readFileSync(okFile, "utf8");
  assert.deepEqual(scanTimingSource(okFile, source), []);
  const stripped = source.replace(/\/\/ pelegate-real-time:[^\n]*/g, "");
  // Date.now() <, new Date().getTime() >, now(), and the two calls inside the wrapped statement.
  assert.deepEqual(
    scanTimingSource(okFile, stripped).map((f) => f.line),
    [6, 7, 8, 11, 12],
  );
});

test("timing: backdating fixture passes, and fails once its constants become variables (negative control)", () => {
  const okFile = join(timingFixture("ok"), "test", "backdate.test.ts");
  const source = readFileSync(okFile, "utf8");
  assert.deepEqual(scanTimingSource(okFile, source), []);
  const lowered = source.replace(/\bHOUR\b/g, "hour").replace(/MAX_AGE/g, "maxAge");
  // a, c, e, f, g reference a name; b and d keep their literals and stay exempt.
  assert.deepEqual(
    scanTimingSource(okFile, lowered).map((f) => f.line),
    [3, 5, 7, 8, 9],
  );
});

test("timing: an annotation with an empty reason does not exempt", () => {
  const findings = scanTiming(timingFixture("empty-reason"));
  assert.equal(findings.length, 1);
  assert.match(findings[0]!.message, /setTimeout\(\) sleeps/);
});

test("timing: each rule flags its own violation and nothing next to it", () => {
  const cases: [source: string, ...expected: RegExp[]][] = [
    ["setTimeout(() => {}, 5);", /setTimeout\(\) sleeps/],
    ["setTimeout(() => {}, ms);", /setTimeout\(\) sleeps/],
    ["setInterval(() => {}, 5);", /setInterval\(\) sleeps/],
    ["globalThis.setInterval(() => {}, 5);", /globalThis\.setInterval\(\)/],
    ["setTimeout(() => {}, 0);"],
    ["setTimeout(() => {});"],
    [
      'import { setTimeout } from "node:timers";\nsetTimeout(() => {}, 9);',
      /setTimeout\(\) sleeps/,
    ],
    [
      'import { setTimeout as sleep } from "node:timers/promises";\nawait sleep(9);',
      /timers\/promises sleep\(\)/,
    ],
    ['import { setTimeout as sleep } from "node:timers/promises";\nawait sleep(0);'],
    [
      'import { scheduler } from "timers/promises";\nawait scheduler.wait(9);',
      /scheduler\.wait\(\)/,
    ],
    [
      "const clock = { setTimeout(fn: () => void, ms: number) {} };\nclock.setTimeout(() => {}, 9);",
    ],
    ["performance.now();", /performance\.now\(\)/],
    ["globalThis.performance.now();", /performance\.now\(\)/],
    ['import { performance as p } from "node:perf_hooks";\np.now();', /performance\.now\(\)/],
    ["process.hrtime();", /process\.hrtime\(\)/],
    ["process.hrtime.bigint();", /process\.hrtime\.bigint\(\)/],
    ['import { hrtime } from "node:process";\nhrtime.bigint();', /process\.hrtime\.bigint\(\)/],
    ["const t = Date.now();"],
    ["const t = { at: Date.now() + 5 };"],
    ["const d = Date.now() - start;", /Date\.now\(\) in a subtraction/],
    ["const d = start - (Date.now());", /Date\.now\(\) in a subtraction/],
    [
      "const d = Date.now() - Date.now();",
      /Date\.now\(\) in a subtraction/,
      /Date\.now\(\) in a subtraction/,
    ],
    ['import { createNodeClock } from "x.ts";', /createNodeClock imported/],
    ["ns.createNodeClock();", /createNodeClock\(\) called/],
    // The annotation covers its own line and the comment line directly above, nothing else.
    ["setTimeout(() => {}, 5); // pelegate-real-time: why"],
    ["// pelegate-real-time: why\nsetTimeout(() => {}, 5);"],
    ["// pelegate-real-time: why\n\nsetTimeout(() => {}, 5);", /setTimeout\(\) sleeps/],
    ["const a = 1; // pelegate-real-time: why\nsetTimeout(() => {}, 5);", /setTimeout\(\) sleeps/],
    ["setTimeout(() => {}, 5); // pelegate-protocol: wrong tag", /setTimeout\(\) sleeps/],
    // An annotation covers the whole statement that contains the finding, not only the finding's line.
    ["// pelegate-real-time: why\nconst x = [\n  1,\n  setTimeout(() => {}, 5),\n];"],
    [
      "// pelegate-real-time: why\nconst a = 1;\nconst x = [\n  setTimeout(() => {}, 5),\n];",
      /setTimeout\(\) sleeps/,
    ],
    [
      "const a = 1; // pelegate-real-time: why\nconst x = [\n  setTimeout(() => {}, 5),\n];",
      /setTimeout\(\) sleeps/,
    ],
    [
      "// pelegate-real-time: why\ntest('t', () => {\n  setTimeout(() => {}, 5);\n});",
      /setTimeout\(\) sleeps/,
    ],
    // Annotations are comments: the same text in a string or template literal exempts nothing.
    ['setTimeout(() => {}, 5, "// pelegate-real-time: why");', /setTimeout\(\) sleeps/],
    ["setTimeout(() => {}, 5, `// pelegate-real-time: why`);", /setTimeout\(\) sleeps/],
    ['const s = "// pelegate-real-time: why";\nsetTimeout(() => {}, 5);', /setTimeout\(\) sleeps/],
    ["setTimeout(() => {}, 5); /* pelegate-real-time: why */", /setTimeout\(\) sleeps/],
    // Wall-clock reads as operands of comparisons, and new Date().getTime() as an operand.
    ["if (Date.now() < deadline) {}", /Date\.now\(\) in a comparison/],
    ["if (deadline <= Date.now()) {}", /Date\.now\(\) in a comparison/],
    ["if ((Date.now()) > deadline) {}", /Date\.now\(\) in a comparison/],
    ["if (deadline >= Date.now()) {}", /Date\.now\(\) in a comparison/],
    ["if (Date.now() === deadline) {}"],
    ["if (Date.now() + 5 < deadline) {}"],
    ["if (performance.now() < deadline) {}", /performance\.now\(\) reads real elapsed time/],
    ["const d = new Date().getTime() - start;", /new Date\(\)\.getTime\(\) in a subtraction/],
    ["if (start < new Date().getTime()) {}", /new Date\(\)\.getTime\(\) in a comparison/],
    ["const t = new Date().getTime();"],
    ["const d = new Date(5).getTime() - start;"],
    ["const d = other.getTime() - start;"],
    // A wall-clock read minus a constant backdates a timestamp; any other operand may be elapsed time.
    ["const t = Date.now() - HOUR;"],
    ["const t = Date.now() - 5_000;"],
    ["const t = Date.now() - 10 * HOUR;"],
    ["const t = (Date.now() - 86_400_000) / 1000;"],
    ["const t = Date.now() - cfg.MAX_AGE;"],
    ["const t = new Date().getTime() - 2 * HOUR;"],
    ["const t = Date.now() - (HOUR + 1);"],
    ["if (Date.now() - HOUR < deadline) {}"],
    ["const d = Date.now() - t0;", /Date\.now\(\) in a subtraction/],
    ["const d = Date.now() - ms;", /Date\.now\(\) in a subtraction/],
    ["const d = Date.now() - HOUR * n;", /Date\.now\(\) in a subtraction/],
    ["const d = Date.now() - cfg[KEY];", /Date\.now\(\) in a subtraction/],
    ["const d = HOUR - Date.now();", /Date\.now\(\) in a subtraction/],
    ["const d = new Date().getTime() - start;", /new Date\(\)\.getTime\(\) in a subtraction/],
    ["const d = performance.now() - HOUR;", /performance\.now\(\)/],
    ["if (Date.now() > HOUR) {}", /Date\.now\(\) in a comparison/],
    // Destructured performance.now and process.hrtime.
    ["const { now } = performance;\nnow();", /performance\.now\(\)/],
    ["const { now: n = 0 } = globalThis.performance;\nn();", /performance\.now\(\)/],
    ["const { performance: p } = globalThis;\np.now();", /performance\.now\(\)/],
    ["const { now } = performance;\nconst t = 1;"],
    ["const { now } = other;\nnow();"],
    ["const { hrtime } = process;\nhrtime.bigint();", /process\.hrtime\.bigint\(\)/],
    // Timers loaded through import() and require().
    [
      'const { setTimeout: sleep } = await import("node:timers/promises");\nawait sleep(9);',
      /timers\/promises sleep\(\)/,
    ],
    ['const { setTimeout: sleep } = await import("node:timers/promises");\nawait sleep(0);'],
    [
      'const t = await import("timers/promises");\nawait t.setTimeout(9);',
      /timers\/promises setTimeout\(\)/,
    ],
    [
      'const t = await import("node:timers/promises");\nawait t.scheduler.wait(9);',
      /scheduler\.wait\(\)/,
    ],
    [
      'await (await import("node:timers/promises")).setTimeout(9);',
      /timers\/promises setTimeout\(\)/,
    ],
    [
      'const t = require("node:timers");\nt.setTimeout(() => {}, 9);',
      /timers setTimeout\(\) sleeps/,
    ],
    ['const { setInterval: i } = require("timers");\ni(() => {}, 9);', /i\(\) sleeps/],
    [
      'import * as t from "node:timers";\nt.setTimeout(() => {}, 9);',
      /timers setTimeout\(\) sleeps/,
    ],
    ['const { performance: p } = require("node:perf_hooks");\np.now();', /performance\.now\(\)/],
    [
      'const perf = await import("node:perf_hooks");\nperf.performance.now();',
      /performance\.now\(\)/,
    ],
    ['const t = require("./not-timers.ts");\nt.setTimeout(() => {}, 9);'],
    ['const { setTimeout: s } = require("node:timers/promises");\ns(0);'],
    // A timers/promises setTimeout import replaces the global: the delay is its first argument.
    [
      'import { setTimeout } from "node:timers/promises";\nawait setTimeout(9);',
      /timers\/promises setTimeout\(\)/,
    ],
    // Atomics.wait and waitAsync sleep only with a nonzero finite timeout.
    ["Atomics.wait(cells, 0, 0, 50);", /Atomics\.wait\(\) sleeps/],
    ["globalThis.Atomics.waitAsync(cells, 0, 0, ms);", /Atomics\.waitAsync\(\) sleeps/],
    ["Atomics.wait(cells, 0, 0);"],
    ["Atomics.wait(cells, 0, 0, 0);"],
    ["Atomics.wait(cells, 0, 0, Infinity);"],
    ["Atomics.notify(cells, 0, 1);"],
    ["export const = 1;", /parse error/],
  ];
  for (const [source, ...expected] of cases) {
    assertFindings(scanTimingSource("a.test.ts", source), expected, source);
  }
});

test("timing: scope is *.test.ts, *.fixture.ts, test/ and test-workers/, not root test/fixtures or other source", (t) => {
  const call = "setTimeout(() => {}, 5);\n";
  const root = tempTree(t, {
    "test/a.ts": call,
    "test/fixtures/b.ts": call,
    "packages/p/src/c.test.ts": call,
    "packages/p/src/d.ts": call,
    "packages/p/src/h.fixture.ts": call,
    "packages/p/scripts/test-workers/w.ts": call,
    "packages/p/scripts/i.ts": call,
    "packages/p/src/test-workers-not/j.ts": call,
    "packages/p/test/sub/e.ts": call,
    "packages/p/test/fixtures/f.ts": call,
    "packages/p/node_modules/x/test/g.ts": call,
    "scripts/h.test.ts": call,
  });
  const found = scanTiming(root).map((f) => relative(root, f.file).split(sep).join("/"));
  assert.deepEqual(found, [
    "packages/p/scripts/test-workers/w.ts",
    "packages/p/src/c.test.ts",
    "packages/p/src/h.fixture.ts",
    "packages/p/test/fixtures/f.ts",
    "packages/p/test/sub/e.ts",
    "test/a.ts",
  ]);
});

test("timing ratchet: over the baseline fails, under it fails, equal passes", (t) => {
  const two = "setTimeout(() => {}, 5);\nsetTimeout(() => {}, 6);\n";
  const root = tempTree(t, { "test/a.test.ts": two, "test/b.test.ts": two });
  const run = (baseline: Record<string, number>) => applyRatchet(root, scanTiming(root), baseline);
  assert.deepEqual(run({ "test/a.test.ts": 2, "test/b.test.ts": 2 }), []);
  const over = messages(run({ "test/a.test.ts": 2, "test/b.test.ts": 1 }));
  assert.match(over, /2 unmarked real-time use\(s\), the baseline allows 1/);
  const absent = run({ "test/a.test.ts": 2 });
  assert.ok(absent.every((f) => f.file.endsWith("b.test.ts")));
  assert.match(messages(absent), /the baseline allows 0/);
  const under = run({ "test/a.test.ts": 3, "test/b.test.ts": 2 });
  assert.equal(under.length, 1);
  assert.match(under[0]!.message, /lower the baseline to 2/);
  const gone = run({ "test/a.test.ts": 2, "test/b.test.ts": 2, "test/deleted.test.ts": 1 });
  assert.match(messages(gone), /lower the baseline to 0/);
});

test("timing ratchet: a baseline raised above the merge base fails, equal or lower passes", () => {
  const root = "/r";
  const prev = { "test/a.test.ts": 2, "test/b.test.ts": 1 };
  assert.deepEqual(baselineGrowth(root, prev, prev), []);
  assert.deepEqual(baselineGrowth(root, { "test/a.test.ts": 1 }, prev), []);
  const raised = baselineGrowth(root, { "test/a.test.ts": 3, "test/b.test.ts": 1 }, prev);
  assert.equal(raised.length, 1);
  assert.match(
    raised[0]!.message,
    /test\/a\.test\.ts is baselined at 3 but the merge base allows 2/,
  );
  const added = baselineGrowth(root, { ...prev, "test/new.test.ts": 1 }, prev);
  assert.equal(added.length, 1);
  assert.match(
    added[0]!.message,
    /test\/new\.test\.ts is baselined at 1 but the merge base allows 0/,
  );
});

test("timing ratchet: checkTiming compares with the previous baseline, and skips with one notice when it is unavailable", (t) => {
  const root = tempTree(t, {
    "test/a.test.ts": "setTimeout(() => {}, 5);\n",
    "scripts/check-timing.baseline.json": '{ "test/a.test.ts": 1 }',
  });
  const notices: string[] = [];
  const notice = (line: string) => notices.push(line);
  assert.deepEqual(checkTiming(root, { baseline: { "test/a.test.ts": 1 } }, notice), []);
  assert.deepEqual(notices, []);
  const grown = checkTiming(root, { baseline: {} }, notice);
  assert.match(messages(grown), /test\/a\.test\.ts is baselined at 1 but the merge base allows 0/);
  assert.deepEqual(checkTiming(root, { unavailable: "shallow" }, notice), []);
  assert.deepEqual(notices, ["timing: baseline growth not checked: shallow"]);
  // A temp tree is no git checkout: the default reads nothing and skips instead of failing.
  const skipped: string[] = [];
  assert.deepEqual(
    checkTiming(root, undefined, (line) => skipped.push(line)),
    [],
  );
  assert.equal(skipped.length, 1);
  assert.match(skipped[0]!, /^timing: baseline growth not checked: no origin\/main/);
});

test("timing ratchet: shrinking lowers counts and drops zeros, and refuses to raise", (t) => {
  const root = tempTree(t, {
    "test/a.test.ts": "setTimeout(() => {}, 5);\n",
    "test/b.test.ts": "const t = Date.now();\n",
  });
  assert.deepEqual(
    shrunkBaseline(root, { "test/a.test.ts": 3, "test/b.test.ts": 2, "test/gone.test.ts": 1 }),
    { "test/a.test.ts": 1 },
  );
  assert.throws(
    () => shrunkBaseline(root, {}),
    /test\/a\.test\.ts has 1 unmarked.*above its baseline of 0/,
  );
});

test("timing ratchet: --refresh-baseline rewrites to the tree's counts, raising and lowering", (t) => {
  const root = tempTree(t, {
    "test/a.test.ts": "setTimeout(() => {}, 5);\nsetTimeout(() => {}, 6);\n",
    "test/b.test.ts": "const t = Date.now();\n",
    "test/c.test.ts": "setTimeout(() => {}, 5);\n",
  });
  assert.deepEqual(refreshedBaseline(root), { "test/a.test.ts": 2, "test/c.test.ts": 1 });
  // Where shrunkBaseline refuses (a has 2 above its 1), the refresh raises a and lowers the rest.
  assert.throws(() => shrunkBaseline(root, { "test/a.test.ts": 1 }), /above its baseline of 1/);
  assert.deepEqual(applyRatchet(root, scanTiming(root), refreshedBaseline(root)), []);
});

test("timing ratchet: the over-baseline message offers fixing, annotating and the refresh command", (t) => {
  const root = tempTree(t, { "test/a.test.ts": "setTimeout(() => {}, 5);\n" });
  const text = messages(applyRatchet(root, scanTiming(root), {}));
  assert.match(
    text,
    /fix the new one\(s\) or annotate them with `\/\/ pelegate-real-time: <reason>`/,
  );
  assert.match(text, /came from main \(after a rebase or merge\)/);
  assert.match(text, /node scripts\/check-timing\.ts --refresh-baseline/);
  assert.match(text, /only for sites main added/);
  assert.deepEqual(applyRatchet(root, scanTiming(root), { "test/a.test.ts": 1 }), []);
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
