import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";
import { type Finding, isTestFile, lineCol, walk } from "./check-util.ts";

// Flags real time in test code: sleeps, elapsed-time reads and the production node clock. A flagged site
// either moves to FakeClock / waitFor or carries `// pelegate-real-time: <reason>` on its line or the line
// above. Sites that predate the check sit in check-timing.baseline.json, a ratchet that may only shrink.

const ANNOTATION = /\/\/\s*pelegate-real-time:\s*\S/;
export const BASELINE_PATH = "scripts/check-timing.baseline.json";
const HINT =
  "use FakeClock (packages/pelegate/test/support/fake-clock.ts) for time, or waitFor (packages/pelegate/test/support/wait.ts) to wait on a condition; " +
  "a site that must use real time carries `// pelegate-real-time: <reason>` on its line or the line above";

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

/** Test code: every *.test.ts and file under a test/ directory in packages/*, plus the root test/ (not test/fixtures). */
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
        if (isTestFile(f) || rel.split("/").slice(0, -1).includes("test")) files.push(f);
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
  performance: Set<string>;
  process: Set<string>;
  hrtime: Set<string>;
}

function collectNames(program: any): Names {
  const names: Names = {
    callbackTimers: new Set(["setTimeout", "setInterval"]),
    promiseTimers: new Set(),
    schedulers: new Set(),
    promiseNamespaces: new Set(),
    performance: new Set(["performance"]),
    process: new Set(["process"]),
    hrtime: new Set(),
  };
  for (const node of program.body ?? []) {
    if (node.type !== "ImportDeclaration") continue;
    const source = String(node.source?.value ?? "");
    for (const spec of node.specifiers ?? []) {
      const local = spec.local?.name as string;
      const imported = spec.imported?.name ?? spec.imported?.value;
      if (spec.type !== "ImportSpecifier") {
        if (PROMISE_TIMER_MODULES.has(source)) names.promiseNamespaces.add(local);
        else if (PROCESS_MODULES.has(source)) names.process.add(local);
        continue;
      }
      if (PROMISE_TIMER_MODULES.has(source)) {
        if (imported === "setTimeout" || imported === "setInterval") names.promiseTimers.add(local);
        else if (imported === "scheduler") names.schedulers.add(local);
      } else if (TIMER_MODULES.has(source)) {
        if (imported === "setTimeout" || imported === "setInterval")
          names.callbackTimers.add(local);
      } else if (PERF_MODULES.has(source)) {
        if (imported === "performance") names.performance.add(local);
      } else if (PROCESS_MODULES.has(source)) {
        if (imported === "hrtime") names.hrtime.add(local);
      }
    }
  }
  return names;
}

const isId = (n: any, names: Set<string>) => n?.type === "Identifier" && names.has(n.name);
const propName = (m: any): string | undefined =>
  m?.type === "MemberExpression" && !m.computed ? m.property?.name : undefined;
const unwrap = (n: any): any => (n?.type === "ParenthesizedExpression" ? unwrap(n.expression) : n);

/** `globalThis.x` / `global.x` or a bare `x`: the object of a member callee that is the global scope. */
const isGlobalObject = (n: any) => n?.type === "Identifier" && GLOBAL_OBJECTS.has(n.name);

function isDateNow(call: any): boolean {
  const c = call?.callee;
  return (
    call?.type === "CallExpression" &&
    propName(c) === "now" &&
    c.object?.type === "Identifier" &&
    c.object.name === "Date"
  );
}

/** What the call is, as a short description for the message, or undefined. Delay-bearing calls report their delay arg. */
function sleepKind(call: any, names: Names): { label: string; delay: number } | undefined {
  const c = call.callee;
  if (isId(c, names.callbackTimers)) return { label: `${c.name}()`, delay: 1 };
  if (isId(c, names.promiseTimers)) return { label: `timers/promises ${c.name}()`, delay: 0 };
  const prop = propName(c);
  if (prop === "setTimeout" || prop === "setInterval") {
    if (isGlobalObject(c.object)) return { label: `${c.object.name}.${prop}()`, delay: 1 };
    if (isId(c.object, names.promiseNamespaces))
      return { label: `timers/promises ${prop}()`, delay: 0 };
  }
  if (prop === "wait") {
    const o = c.object;
    if (isId(o, names.schedulers)) return { label: "scheduler.wait()", delay: 0 };
    if (propName(o) === "scheduler" && isId(o.object, names.promiseNamespaces))
      return { label: "scheduler.wait()", delay: 0 };
  }
  return undefined;
}

function timeKind(call: any, names: Names): string | undefined {
  const c = call.callee;
  if (propName(c) === "now") {
    const o = c.object;
    if (isId(o, names.performance)) return "performance.now()";
    if (propName(o) === "performance" && isGlobalObject(o.object)) return "performance.now()";
  }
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
  const add = (offset: number, message: string) => {
    const { line, col } = lineCol(source, offset);
    const above = (lines[line - 2] ?? "").trim();
    if (ANNOTATION.test(lines[line - 1] ?? "")) return;
    if (above.startsWith("//") && ANNOTATION.test(above)) return;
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
    } else if (n.type === "BinaryExpression" && n.operator === "-") {
      for (const side of [unwrap(n.left), unwrap(n.right)]) {
        if (isDateNow(side)) {
          add(
            side.start,
            `Date.now() in a subtraction measures elapsed real time, which stretches under load; ${HINT}`,
          );
        }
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
        if (arg === undefined || (arg.type === "Literal" && arg.value === 0)) return;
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
      message: `${count} unmarked real-time use(s), the baseline allows ${allowed}; fix the new one(s) or annotate them. All unmarked in this file are listed next`,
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

export function checkTiming(root: string): Finding[] {
  return applyRatchet(root, scanTiming(root), readBaseline(root));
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
  if (process.argv[2] === "--shrink-baseline") {
    try {
      const next = shrunkBaseline(root, readBaseline(root));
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
    console.error("usage: node scripts/check-timing.ts --shrink-baseline");
    process.exit(2);
  }
}
