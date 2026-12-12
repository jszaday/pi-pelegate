import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { GUARD_ENV } from "./freehand-guard.ts";
import { guardedLauncher, type FreehandGuard } from "./freehand-guard-client.ts";
import type { FreehandLauncher, FreehandSpawn } from "./freehand-process.ts";

const MAIN = fileURLToPath(new URL("../cli/main.ts", import.meta.url));
const CLIENT = fileURLToPath(new URL("./freehand-guard-client.ts", import.meta.url));
const PROCESS = fileURLToPath(new URL("./freehand-process.ts", import.meta.url));

const spec = (over: Partial<FreehandSpawn> = {}): FreehandSpawn => ({
  command: "/bin/true",
  args: [],
  cwd: "/",
  env: { A: "1" },
  stdin: "",
  onEvent: () => {},
  ...over,
});

test("guardedLauncher gives each run its own token and tracks the pid until the run ends", async () => {
  const calls: string[] = [];
  const guard: FreehandGuard = {
    track: (pid, token) => calls.push(`track ${pid} ${token}`),
    untrack: (pid) => calls.push(`untrack ${pid}`),
  };
  let seenEnv: Readonly<Record<string, string>> = {};
  let finish: () => void = () => {};
  const inner: FreehandLauncher = (input) => {
    seenEnv = input.env;
    return {
      pid: 77,
      interrupt: () => false,
      done: new Promise((resolve) => {
        finish = () =>
          resolve({
            code: 0,
            signal: null,
            stderrTail: "",
            malformedLines: 0,
            toolStarts: 0,
          });
      }),
    };
  };
  const tokens = ["t1", "t2"];
  const launch = guardedLauncher(inner, guard, () => tokens.shift()!);
  const run = launch(spec());
  assert.equal(seenEnv[GUARD_ENV], "t1");
  assert.equal(seenEnv.A, "1", "the caller's environment is kept");
  assert.deepEqual(calls, ["track 77 t1"]);
  finish();
  await run.done;
  await Promise.resolve();
  assert.deepEqual(calls, ["track 77 t1", "untrack 77"]);
});

test("a run that never started (no pid) is not tracked", () => {
  const calls: string[] = [];
  const guard: FreehandGuard = {
    track: () => calls.push("track"),
    untrack: () => calls.push("untrack"),
  };
  const inner: FreehandLauncher = () => ({
    pid: undefined,
    interrupt: () => false,
    done: Promise.resolve({
      code: null,
      signal: null,
      stderrTail: "",
      malformedLines: 0,
      toolStarts: 0,
    }),
  });
  guardedLauncher(inner, guard)(spec());
  assert.deepEqual(calls, []);
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 50) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

/**
 * A real driver process: it starts a fake `freehand` (which starts a `sleep` in its group) through the
 * real process launcher, guarded or not, writes the pids to a file, and idles until killed.
 */
function startDriver(t: TestContext, guarded: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-fhguard-"));
  const pids = join(dir, "pids.json");
  const fake = join(dir, "freehand");
  writeFileSync(
    fake,
    `#!${process.execPath}
const { spawn } = require("node:child_process");
const sleeper = spawn("sleep", ["300"], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(join(dir, "fake.json"))}, JSON.stringify({ freehand: process.pid, sleep: sleeper.pid }));
process.stdin.resume();
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );
  const driverSource = join(dir, "driver.ts");
  writeFileSync(
    driverSource,
    `import { writeFileSync } from "node:fs";
import { guardedLauncher, startFreehandGuard } from ${JSON.stringify(CLIENT)};
import { spawnFreehand } from ${JSON.stringify(PROCESS)};
const guard = ${guarded} ? startFreehandGuard({ nodePath: process.execPath, mainPath: ${JSON.stringify(MAIN)}, graceMs: 500, logPath: ${JSON.stringify(join(dir, "guard.log"))}, onLost: () => {} }) : undefined;
const launch = guard ? guardedLauncher(spawnFreehand, guard) : spawnFreehand;
const run = launch({ command: ${JSON.stringify(fake)}, args: [], cwd: ${JSON.stringify(dir)}, env: { PATH: process.env.PATH ?? "" }, stdin: "task", onEvent() {} });
writeFileSync(${JSON.stringify(pids)}, JSON.stringify({ driver: process.pid, guard: guard?.pid, run: run.pid }));
setInterval(() => {}, 1000);
`,
  );
  const driver = spawn(process.execPath, [driverSource], { stdio: "ignore" });
  const read = (file: string) =>
    existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, number>)
      : undefined;
  const all = () => ({ ...read(pids), ...read(join(dir, "fake.json")) });
  t.after(() => {
    // Whatever a failed test left behind is ended by the pids it recorded.
    const p = all();
    for (const pid of [p.sleep, p.freehand, p.guard, p.driver])
      if (pid !== undefined)
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return { driver, all, dir };
}

test("SIGKILL of the driver ends FreeHand, its command and the guard, and the guard says so", async (t) => {
  const { driver, all, dir } = startDriver(t, true);
  assert.ok(await until(() => all().sleep !== undefined && all().guard !== undefined, 10000));
  const p = all();
  driver.kill("SIGKILL");
  assert.ok(
    await until(() => !alive(p.freehand!) && !alive(p.sleep!) && !alive(p.guard!), 10000),
    "FreeHand, sleep and the guard are all gone",
  );
  assert.match(
    readFileSync(join(dir, "guard.log"), "utf8"),
    /group \d+ was running.*ended after SIGINT/,
  );
});

test("negative control: without the guard the same SIGKILL leaves FreeHand and its command running", async (t) => {
  const { driver, all } = startDriver(t, false);
  assert.ok(await until(() => all().sleep !== undefined, 10000));
  const p = all();
  driver.kill("SIGKILL");
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(
    alive(p.freehand!) && alive(p.sleep!),
    "the orphan survives; this is what the guard fixes",
  );
});

test("a driver that ends cleanly with no run leaves nothing: the guard exits and signals no group", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-fhguard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const guard = spawn(process.execPath, [MAIN, "freehand-guard", "--grace-ms", "500"], {
    stdio: ["pipe", "ignore", "pipe"],
  });
  let stderr = "";
  guard.stderr.on("data", (c) => (stderr += c));
  guard.stdin.end();
  const code = await new Promise((resolve) => guard.once("exit", resolve));
  assert.equal(code, 0);
  assert.equal(stderr, "");
});

test("freehand-guard without --grace-ms fails with the cause and the action", async () => {
  const guard = spawn(process.execPath, [MAIN, "freehand-guard"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  guard.stderr.on("data", (c) => (stderr += c));
  const code = await new Promise((resolve) => guard.once("exit", resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /--grace-ms .* is required\. Action:/);
});
