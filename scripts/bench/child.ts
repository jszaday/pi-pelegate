// One scenario on one tree, in its own process: node child.ts --scenario NAME --tree DIR
// [--scenarios DIR] [--tmp DIR] [--smoke]. Prints one line, "BENCH_RESULT " + JSON. Given --tmp, the
// caller owns that directory and removes it; without it the child makes one and removes it before
// exiting. --smoke runs each scenario at a tiny size: its counters mean nothing, but its own sanity
// checks still run, which is what test/bench-smoke-*.test.ts rely on to catch a scenario that broke.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installCounters } from "./counters.ts";

const optional = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const arg = (name: string): string => {
  const value = optional(name);
  if (value === undefined) throw new Error(`child.ts needs --${name}`);
  return value;
};

const counters = installCounters();
// Isolate from any live hc, as the test environment does.
for (const key of ["HC_SOCKET", "HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE", "HC_SESSION"]) {
  delete process.env[key];
}
const given = optional("tmp");
const tmpDir = given ?? mkdtempSync(join(tmpdir(), "pelegate-bench-"));
const scenariosDir = resolve(optional("scenarios") ?? join(import.meta.dirname, "scenarios"));
let result: unknown;
let failure: string | undefined;
try {
  const scenario = (await import(pathToFileURL(join(scenariosDir, `${arg("scenario")}.ts`)).href))
    .default;
  result = await scenario.run({
    tree: arg("tree"),
    counters,
    tmpDir,
    smoke: process.argv.includes("--smoke"),
  });
} catch (error) {
  failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
} finally {
  if (given === undefined) rmSync(tmpDir, { recursive: true, force: true });
}
console.log(
  `BENCH_RESULT ${JSON.stringify(failure === undefined ? { ok: true, result } : { ok: false, error: failure })}`,
);
// Open fs watchers and timers from the code under test must not keep the process alive.
process.exit(0);
