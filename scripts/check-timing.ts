import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";
import { type Finding, isTestFile, lineCol, walk } from "./check-util.ts";

// Flags real time in test code: sleeps (timers, timers/promises, scheduler.wait, Atomics.wait with a timeout),
// elapsed-time reads (performance.now, process.hrtime, Date.now() or new Date().getTime() as an operand of a
// subtraction or a < <= > >= comparison) and the production node clock. Timer modules are followed through
// static imports, import() and require(), and `const { now } = performance` style destructuring.
//
// A flagged site either moves to FakeClock / waitFor or carries `// pelegate-real-time: <reason>` in a real
// comment (not inside a string literal) on its line, on the own-line comment directly above it, or likewise on
// the first line of the statement that contains it, so one annotation above a call wrapped over several lines
// covers it. Sites that predate the check sit in check-timing.baseline.json, a ratchet that may only shrink (`--shrink-baseline`);
// `--refresh-baseline` rewrites it to the tree's counts, for sites that main added.
//
// Limits, by design (a syntactic check cannot do better without type or data-flow analysis):
// - The baseline counts sites per file, so swapping one baselined site for another in the same file is not
//   caught; only the count is.
// - A subtraction with a wall-clock read on the left and a constant on the right (a numeric literal, an
//   UPPER_SNAKE_CASE identifier or member such as `HOUR` or `cfg.MAX_AGE`, or an arithmetic expression of
//   those alone: `Date.now() - 10 * HOUR`) backdates a timestamp and is not flagged. A lowercase operand
//   (`Date.now() - ms`, `Date.now() - start`) is not provably constant, so it stays flagged: annotate it, or
//   name the constant in UPPER_SNAKE_CASE.
// - Elapsed time computed from stored timestamps (`const t0 = Date.now(); ...; const t1 = Date.now(); t1 - t0`)
//   is not caught: a plain Date.now() is a legitimate timestamp, and only a direct operand is flagged.
// - Names are matched by spelling and import, not by scope: a shadowed `setTimeout` is still a timer, and a
//   timer or clock reached through an alias the check does not follow (a callback passed in, a re-export) is
//   not seen.
// - Not recognised, so not flagged: AbortSignal.timeout, a deadline compared as `new Date() < deadline`,
//   `globalThis.Date.now()`, `promisify(setTimeout)`, `timers.promises.setTimeout` (a member of a namespace),
//   a namespace destructured from import() (`const { promises } = await import("node:timers")`) and a bare
//   `createNodeClock()` obtained from import().
// - One annotation above a class or object literal exempts every initialiser inside it, since the statement
//   that contains a site starts on that line.
//
// The ratchet also compares the baseline file with its copy at the merge base with origin/main, so raising
// an entry or adding a file by hand fails; that comparison is skipped, with one notice line, where git, the
// remote or the file at the base is not available (a shallow clone).

const ANNOTATION_BODY = /^\s*pelegate-real-time:\s*\S/;
export const BASELINE_PATH = "scripts/check-timing.baseline.json";
const HINT =
  "use FakeClock (packages/pelegate/test/support/fake-clock.ts) for time, or waitFor (packages/pelegate/test/support/wait.ts) to wait on a condition; " +
  "a site that must use real time carries `// pelegate-real-time: <reason>` on its line or the line above";

const CONSTANT_NAME = /^[A-Z][A-Z0-9_]*$/;
const CONSTANT_OPERATORS = new Set(["+", "-", "*", "/", "%", "**"]);

/** A numeric literal, an UPPER_SNAKE_CASE identifier or member, or arithmetic over those alone. */
function isConstantOperand(node: any): boolean {
  const n = unwrap(node);
  switch (n?.type) {
    case "Literal":
      return typeof n.value === "number" || typeof n.value === "bigint";
    case "Identifier":
      return CONSTANT_NAME.test(n.name);
    case "MemberExpression":
      return !n.computed && CONSTANT_NAME.test(n.property?.name ?? "");
    case "UnaryExpression":
      return (n.operator === "-" || n.operator === "+") && isConstantOperand(n.argument);
    case "BinaryExpression":
      return (
        CONSTANT_OPERATORS.has(n.operator) &&
        isConstantOperand(n.left) &&
        isConstantOperand(n.right)
      );
    default:
      return false;
  }
}

const COMPARISONS = new Set(["<", "<=", ">", ">="]);
const GLOBAL_OBJECTS = new Set(["globalThis", "global", "self"]);
const PROMISE_TIMER_MODULES = new Set(["node:timers/promises", "timers/promises"]);
const TIMER_MODULES = new Set(["node:timers", "timers"]);
const PERF_MODULES = new Set(["node:perf_hooks", "perf_hooks"]);
const PROCESS_MODULES = new Set(["node:process", "process"]);

const SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...tsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

const exists = (dir: string) => {
  try {
    readdirSync(dir);
    return true;
  } catch {
    return false;
  }
};

const posixRel = (root: string, file: string) => relative(root, file).split(sep).join("/");

/** Test-only code in a package: *.test.ts, *.fixture.ts (child-process fixtures), and files under test/ or test-workers/. */
const isPackageTestCode = (rel: string, file: string) =>
  isTestFile(file) ||
  file.endsWith(".fixture.ts") ||
  rel
    .split("/")
    .slice(0, -1)
    .some((seg) => seg === "test" || seg === "test-workers");

/** Test code: test-only code in packages/* (see isPackageTestCode), plus the root test/ (not test/fixtures). */
export function listTimingFiles(root: string): string[] {
  const files: string[] = [];
  const rootTest = join(root, "test");
  if (exists(rootTest)) {
    for (const f of tsFiles(rootTest)) {
      if (!posixRel(root, f).startsWith("test/fixtures/")) files.push(f);
    }
  }
  const packagesDir = join(root, "packages");
  if (exists(packagesDir)) {
    for (const pkg of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      for (const f of tsFiles(join(packagesDir, pkg.name))) {
        const rel = posixRel(join(packagesDir, pkg.name), f);
        if (isPackageTestCode(rel, f)) files.push(f);
      }
    }
  }
  return files.sort();
}

interface Names {
  /** Local names that call the callback-style timers (global setTimeout/setInterval, or from node:timers). */
  callbackTimers: Set<string>;
  /** Local names of node:timers/promises setTimeout/setInterval. */
  promiseTimers: Set<string>;
  /** Local names of node:timers/promises `scheduler`. */
  schedulers: Set<string>;
  /** Namespace/default imports of node:timers/promises (`timers.setTimeout`, `timers.scheduler.wait`). */
  promiseNamespaces: Set<string>;
  /** Namespace/default imports of node:timers (`timers.setTimeout`). */
  callbackNamespaces: Set<string>;
  performance: Set<string>;
  /** Namespace/default imports of node:perf_hooks (`perf.performance.now`). */
  perfNamespaces: Set<string>;
  /** Local names bound to `performance.now` by destructuring (`const { now } = performance`). */
  perfNow: Set<string>;
  process: Set<string>;
  hrtime: Set<string>;
}

function collectNames(program: any): Names {
  const names: Names = {
    callbackTimers: new Set(["setTimeout", "setInterval"]),
    promiseTimers: new Set(),
    schedulers: new Set(),
    promiseNamespaces: new Set(),
    callbackNamespaces: new Set(),
    performance: new Set(["performance"]),
    perfNamespaces: new Set(),
    perfNow: new Set(),
    process: new Set(["process"]),
    hrtime: new Set(),
  };
  for (const node of program.body ?? []) {
    if (node.type !== "ImportDeclaration") continue;
    const source = String(node.source?.value ?? "");
    for (const spec of node.specifiers ?? []) {
      const local = spec.local?.name as string;
      if (spec.type === "ImportSpecifier") {
        bindNamed(names, source, spec.imported?.name ?? spec.imported?.value, local);
      } else bindNamespace(names, source, local);
    }
  }
  // import()/require() bindings and destructured members, anywhere in the file, after the imports so that
  // `const { now } = performance` sees an imported `performance`.
  walk(program, (n) => {
    if (n.type !== "VariableDeclarator") return;
    const init = unwrap(n.init?.type === "AwaitExpression" ? n.init.argument : n.init);
    const source = moduleOf(init);
    if (source !== undefined) {
      if (n.id?.type === "Identifier") bindNamespace(names, source, n.id.name);
      else for (const [key, local] of destructured(n.id)) bindNamed(names, source, key, local);
    } else if (n.id?.type === "ObjectPattern") {
      for (const [key, local] of destructured(n.id)) bindMember(names, init, key, local);
    }
  });
  return names;
}

/** Bind `import { imported as local } from source` (or its destructured import()/require() form). */
function bindNamed(names: Names, source: string, imported: string, local: string): void {
  if (PROMISE_TIMER_MODULES.has(source)) {
    if (imported === "setTimeout" || imported === "setInterval") {
      names.promiseTimers.add(local);
      names.callbackTimers.delete(local);
    } else if (imported === "scheduler") names.schedulers.add(local);
  } else if (TIMER_MODULES.has(source)) {
    if (imported === "setTimeout" || imported === "setInterval") names.callbackTimers.add(local);
  } else if (PERF_MODULES.has(source)) {
    if (imported === "performance") names.performance.add(local);
  } else if (PROCESS_MODULES.has(source)) {
    if (imported === "hrtime") names.hrtime.add(local);
  }
}

/** Bind a namespace/default import (or `const ns = await import(source)`) of one of the modules. */
function bindNamespace(names: Names, source: string, local: string): void {
  if (PROMISE_TIMER_MODULES.has(source)) names.promiseNamespaces.add(local);
  else if (TIMER_MODULES.has(source)) names.callbackNamespaces.add(local);
  else if (PERF_MODULES.has(source)) names.perfNamespaces.add(local);
  else if (PROCESS_MODULES.has(source)) names.process.add(local);
}

/** Bind `const { key: local } = object` where `object` is a global scope, performance or process. */
function bindMember(names: Names, object: any, key: string, local: string): void {
  if (isGlobalObject(object)) {
    if (key === "setTimeout" || key === "setInterval") names.callbackTimers.add(local);
    else if (key === "performance") names.performance.add(local);
  } else if (isId(object, names.performance) || isGlobalPerformance(object)) {
    if (key === "now") names.perfNow.add(local);
  } else if (isId(object, names.process) && key === "hrtime") names.hrtime.add(local);
}

/** The [key, local name] pairs of an object destructuring pattern; computed and rest elements are skipped. */
function destructured(pattern: any): [string, string][] {
  const out: [string, string][] = [];
  if (pattern?.type !== "ObjectPattern") return out;
  for (const p of pattern.properties ?? []) {
    if (p.type !== "Property" || p.computed) continue;
    const key = p.key?.name ?? p.key?.value;
    const target = p.value?.type === "AssignmentPattern" ? p.value.left : p.value;
    if (typeof key === "string" && target?.type === "Identifier") out.push([key, target.name]);
  }
  return out;
}

const isId = (n: any, names: Set<string>) => n?.type === "Identifier" && names.has(n.name);
const propName = (m: any): string | undefined =>
  m?.type === "MemberExpression" && !m.computed ? m.property?.name : undefined;
const unwrap = (n: any): any => (n?.type === "ParenthesizedExpression" ? unwrap(n.expression) : n);

/** The module specifier of `import("m")`, `await import("m")` or `require("m")`, or undefined. */
function moduleOf(expr: any): string | undefined {
  let n = unwrap(expr);
  if (n?.type === "AwaitExpression") n = unwrap(n.argument);
  let source: any;
  if (n?.type === "ImportExpression") source = n.source;
  else if (
    n?.type === "CallExpression" &&
    n.callee?.type === "Identifier" &&
    n.callee.name === "require" &&
    n.arguments?.length === 1
  )
    source = n.arguments[0];
  return source?.type === "Literal" && typeof source.value === "string" ? source.value : undefined;
}

/** `globalThis.x` / `global.x` or a bare `x`: the object of a member callee that is the global scope. */
const isGlobalObject = (n: any) => n?.type === "Identifier" && GLOBAL_OBJECTS.has(n.name);
const isGlobalPerformance = (n: any) => propName(n) === "performance" && isGlobalObject(n.object);

/** A namespace of the module set: a bound namespace name, or a direct import()/require() of it. */
const isModuleNs = (n: any, bound: Set<string>, modules: Set<string>) => {
  if (isId(n, bound)) return true;
  const source = moduleOf(n);
  return source !== undefined && modules.has(source);
};

function isDateNow(call: any): boolean {
  const c = call?.callee;
  return (
    call?.type === "CallExpression" &&
    propName(c) === "now" &&
    c.object?.type === "Identifier" &&
    c.object.name === "Date"
  );
}

/** `new Date().getTime()`. */
function isNewDateGetTime(call: any): boolean {
  const c = call?.callee;
  const o = unwrap(c?.object);
  return (
    call?.type === "CallExpression" &&
    propName(c) === "getTime" &&
    o?.type === "NewExpression" &&
    o.callee?.type === "Identifier" &&
    o.callee.name === "Date" &&
    (o.arguments?.length ?? 0) === 0
  );
}

/** A wall-clock read that is only a problem as an operand of an elapsed-time computation or a deadline comparison. */
function wallClockRead(n: any): string | undefined {
  if (isDateNow(n)) return "Date.now()";
  if (isNewDateGetTime(n)) return "new Date().getTime()";
  return undefined;
}

/** What the call is, as a short description for the message, or undefined. Delay-bearing calls report their delay arg. */
function sleepKind(call: any, names: Names): { label: string; delay: number } | undefined {
  const c = call.callee;
  if (isId(c, names.callbackTimers)) return { label: `${c.name}()`, delay: 1 };
  if (isId(c, names.promiseTimers)) return { label: `timers/promises ${c.name}()`, delay: 0 };
  const prop = propName(c);
  if (prop === "setTimeout" || prop === "setInterval") {
    if (isGlobalObject(c.object)) return { label: `${c.object.name}.${prop}()`, delay: 1 };
    if (isModuleNs(c.object, names.promiseNamespaces, PROMISE_TIMER_MODULES))
      return { label: `timers/promises ${prop}()`, delay: 0 };
    if (isModuleNs(c.object, names.callbackNamespaces, TIMER_MODULES))
      return { label: `timers ${prop}()`, delay: 1 };
  }
  if (prop === "wait") {
    const o = c.object;
    if (isId(o, names.schedulers)) return { label: "scheduler.wait()", delay: 0 };
    if (
      propName(o) === "scheduler" &&
      isModuleNs(o.object, names.promiseNamespaces, PROMISE_TIMER_MODULES)
    )
      return { label: "scheduler.wait()", delay: 0 };
  }
  if (prop === "wait" || prop === "waitAsync") {
    const o = c.object;
    if (
      (o?.type === "Identifier" && o.name === "Atomics") ||
      (propName(o) === "Atomics" && isGlobalObject(o.object))
    )
      return { label: `Atomics.${prop}()`, delay: 3 };
  }
  return undefined;
}

function timeKind(call: any, names: Names): string | undefined {
  const c = call.callee;
  if (propName(c) === "now") {
    const o = c.object;
    if (isId(o, names.performance) || isGlobalPerformance(o)) return "performance.now()";
    if (propName(o) === "performance" && isModuleNs(o.object, names.perfNamespaces, PERF_MODULES))
      return "performance.now()";
  }
  if (isId(c, names.perfNow)) return "performance.now()";
  if (isId(c, names.hrtime)) return "process.hrtime()";
  if (propName(c) === "hrtime" && isId(c.object, names.process)) return "process.hrtime()";
  if (propName(c) === "bigint") {
    const o = c.object;
    if (isId(o, names.hrtime)) return "process.hrtime.bigint()";
    if (propName(o) === "hrtime" && isId(o.object, names.process)) return "process.hrtime.bigint()";
  }
  return undefined;
}

/** Unmarked real-time uses in one file's source. */
export function scanTimingSource(file: string, source: string): Finding[] {
  const findings: Finding[] = [];
  const lines = source.split("\n");
  const result = parseSync(file, source, { lang: "ts" });
  for (const err of result.errors) {
    findings.push({
      file,
      line: 1,
      col: 1,
      message: `parse error: ${err.message}; fix the syntax so the timing check can run`,
    });
  }
  const names = collectNames(result.program);
  // Annotations are real line comments only, so a `// pelegate-real-time:` inside a string never exempts.
  const annotated = new Set<number>();
  const annotatedOwnLine = new Set<number>();
  for (const c of result.comments ?? []) {
    if (c.type !== "Line" || !ANNOTATION_BODY.test(c.value)) continue;
    const { line, col } = lineCol(source, c.start);
    annotated.add(line);
    if ((lines[line - 1] ?? "").slice(0, col - 1).trim() === "") annotatedOwnLine.add(line);
  }
  const covered = (line: number) => annotated.has(line) || annotatedOwnLine.has(line - 1);
  // The statements, smallest first wins: an annotation above a wrapped call covers the whole statement.
  const statements: { start: number; end: number }[] = [];
  walk(result.program, (n) => {
    if (/(Statement|Declaration)$/.test(n.type) && n.type !== "BlockStatement") statements.push(n);
  });
  const statementLine = (offset: number): number => {
    let best: { start: number; end: number } | undefined;
    for (const st of statements) {
      if (st.start > offset || st.end <= offset) continue;
      if (!best || st.end - st.start < best.end - best.start) best = st;
    }
    return best ? lineCol(source, best.start).line : 0;
  };
  const add = (offset: number, message: string) => {
    const { line, col } = lineCol(source, offset);
    if (covered(line)) return;
    const first = statementLine(offset);
    if (first > 0 && covered(first)) return;
    findings.push({ file, line, col, message });
  };
  walk(result.program, (n) => {
    if (n.type === "ImportSpecifier") {
      const imported = n.imported?.name ?? n.imported?.value;
      if (imported === "createNodeClock") {
        add(
          n.start,
          `createNodeClock imported: a test on the production clock measures real time; ${HINT}`,
        );
      }
    } else if (
      n.type === "BinaryExpression" &&
      (n.operator === "-" || COMPARISONS.has(n.operator))
    ) {
      // performance.now() is flagged wherever it appears, so only the wall-clock reads need an operand rule.
      const use = n.operator === "-" ? "a subtraction" : "a comparison";
      const why =
        n.operator === "-"
          ? "measures elapsed real time, which stretches under load"
          : "waits on a real deadline, which stretches under load";
      for (const side of [unwrap(n.left), unwrap(n.right)]) {
        const read = wallClockRead(side);
        // `Date.now() - HOUR` backdates a timestamp; it measures nothing.
        if (read && n.operator === "-" && side === unwrap(n.left) && isConstantOperand(n.right))
          continue;
        if (read) add(side.start, `${read} in ${use} ${why}; ${HINT}`);
      }
    } else if (n.type === "CallExpression") {
      if (propName(n.callee) === "createNodeClock") {
        add(
          n.start,
          `createNodeClock() called: a test on the production clock measures real time; ${HINT}`,
        );
        return;
      }
      const sleep = sleepKind(n, names);
      if (sleep) {
        const arg = n.arguments?.[sleep.delay];
        if (
          arg === undefined ||
          (arg.type === "Literal" && arg.value === 0) ||
          (arg.type === "Identifier" && arg.name === "Infinity")
        )
          return;
        add(n.start, `${sleep.label} sleeps on real time: the margin shrinks under load; ${HINT}`);
        return;
      }
      const time = timeKind(n, names);
      if (time) {
        add(n.start, `${time} reads real elapsed time, which stretches under load; ${HINT}`);
      }
    }
  });
  return findings;
}

/** Every unmarked real-time use under `root` (ratchet not applied). */
export function scanTiming(root: string): Finding[] {
  return listTimingFiles(root).flatMap((file) =>
    scanTimingSource(file, readFileSync(file, "utf8")),
  );
}

export type Baseline = Record<string, number>;

export function readBaseline(root: string): Baseline {
  try {
    return JSON.parse(readFileSync(join(root, BASELINE_PATH), "utf8")) as Baseline;
  } catch (err: any) {
    if (err?.code === "ENOENT") return {};
    throw new Error(
      `cannot read ${BASELINE_PATH}: ${err.message}; restore it from git or regenerate it with a fresh \`node scripts/check-timing.ts --shrink-baseline\``,
    );
  }
}

export function countByFile(root: string, findings: Finding[]): Baseline {
  const counts: Baseline = {};
  for (const f of findings) {
    const rel = posixRel(root, f.file);
    counts[rel] = (counts[rel] ?? 0) + 1;
  }
  return counts;
}

/** The ratchet: a file's unmarked count may neither exceed nor fall below its baseline. */
export function applyRatchet(root: string, findings: Finding[], baseline: Baseline): Finding[] {
  const counts = countByFile(root, findings);
  const out: Finding[] = [];
  for (const [rel, count] of Object.entries(counts).sort()) {
    const allowed = baseline[rel] ?? 0;
    if (count <= allowed) continue;
    const mine = findings.filter((f) => posixRel(root, f.file) === rel);
    out.push({
      file: join(root, rel),
      line: mine[0]!.line,
      col: mine[0]!.col,
      message: `${count} unmarked real-time use(s), the baseline allows ${allowed}; fix the new one(s) or annotate them with \`// pelegate-real-time: <reason>\`; if they came from main (after a rebase or merge), run \`node scripts/check-timing.ts --refresh-baseline\` (only for sites main added: the baseline may not grow against the merge base for your own). All unmarked in this file are listed next`,
    });
    out.push(...mine);
  }
  for (const [rel, allowed] of Object.entries(baseline).sort()) {
    const count = counts[rel] ?? 0;
    if (count >= allowed) continue;
    out.push({
      file: join(root, rel),
      line: 1,
      col: 1,
      message: `${count} unmarked real-time use(s) but the baseline allows ${allowed}: lower the baseline to ${count} in ${BASELINE_PATH} (run \`node scripts/check-timing.ts --shrink-baseline\`)`,
    });
  }
  return out;
}

/** The baseline at the merge base with origin/main, or why it cannot be read there. */
export type PreviousBaseline = { baseline: Baseline } | { unavailable: string };

/** Reads the baseline file as it was at `git merge-base HEAD origin/main`. */
export function previousBaseline(root: string): PreviousBaseline {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  let base: string;
  try {
    git("rev-parse", "--verify", "--quiet", "origin/main");
  } catch {
    return { unavailable: "no origin/main here (not a git checkout, or no such remote branch)" };
  }
  try {
    base = git("merge-base", "HEAD", "origin/main").trim();
  } catch {
    return { unavailable: "no merge base with origin/main (a shallow clone; fetch full history)" };
  }
  try {
    return { baseline: JSON.parse(git("show", `${base}:${BASELINE_PATH}`)) as Baseline };
  } catch {
    return {
      unavailable: `${BASELINE_PATH} is absent or unreadable at the merge base ${base.slice(0, 9)}`,
    };
  }
}

/** The baseline may only shrink: an entry above its value in `previous`, or a file new to it, fails. */
export function baselineGrowth(root: string, baseline: Baseline, previous: Baseline): Finding[] {
  const out: Finding[] = [];
  for (const [rel, count] of Object.entries(baseline).sort()) {
    const before = previous[rel] ?? 0;
    if (count <= before) continue;
    out.push({
      file: join(root, BASELINE_PATH),
      line: 1,
      col: 1,
      message: `${rel} is baselined at ${count} but the merge base allows ${before}: the baseline only shrinks; fix or annotate the new real-time use(s) instead of raising it`,
    });
  }
  return out;
}

export function checkTiming(
  root: string,
  previous: PreviousBaseline = previousBaseline(root),
  notice: (line: string) => void = console.log,
): Finding[] {
  const baseline = readBaseline(root);
  const out = applyRatchet(root, scanTiming(root), baseline);
  if ("baseline" in previous) out.push(...baselineGrowth(root, baseline, previous.baseline));
  else notice(`timing: baseline growth not checked: ${previous.unavailable}`);
  return out;
}

/** The baseline rewritten to the tree's current per-file counts, raising and lowering, zero entries dropped. */
export function refreshedBaseline(root: string): Baseline {
  const counts = countByFile(root, scanTiming(root));
  const next: Baseline = {};
  for (const rel of Object.keys(counts).sort()) next[rel] = counts[rel]!;
  return next;
}

/** The baseline with counts lowered to the tree and zero entries dropped; throws naming a file that would rise. */
export function shrunkBaseline(root: string, baseline: Baseline): Baseline {
  const counts = countByFile(root, scanTiming(root));
  for (const [rel, count] of Object.entries(counts).sort()) {
    if (count > (baseline[rel] ?? 0)) {
      throw new Error(
        `${rel} has ${count} unmarked real-time use(s), above its baseline of ${baseline[rel] ?? 0}; the baseline only shrinks: fix or annotate the new use(s) instead of raising it`,
      );
    }
  }
  const next: Baseline = {};
  for (const rel of Object.keys(baseline).sort()) {
    const count = counts[rel] ?? 0;
    if (count > 0) next[rel] = count;
  }
  return next;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(import.meta.url), "..", "..");
  const mode = process.argv[2];
  if (mode === "--shrink-baseline" || mode === "--refresh-baseline") {
    try {
      const next =
        mode === "--shrink-baseline"
          ? shrunkBaseline(root, readBaseline(root))
          : refreshedBaseline(root);
      writeFileSync(join(root, BASELINE_PATH), `${JSON.stringify(next, null, 2)}\n`);
      const total = Object.values(next).reduce((a, b) => a + b, 0);
      console.log(
        `baseline written: ${Object.keys(next).length} file(s), ${total} unmarked use(s)`,
      );
    } catch (err: any) {
      console.error(err.message);
      process.exit(1);
    }
  } else {
    console.error("usage: node scripts/check-timing.ts --shrink-baseline | --refresh-baseline");
    process.exit(2);
  }
}
