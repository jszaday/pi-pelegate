// `hook stop` of a delegated Claude child killed for real (SIGKILL) before each of its writes and
// after its last one. Claude Code ignores what a killed hook printed, so what is on disk has to
// bring the text or the result back.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { child as childFiles } from "../../test/support/cli-process.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { childRewake } from "./child-main.ts";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const SESSION = "22222222-2222-4222-8222-222222222222";

/**
 * Preloaded into the hook: kills it before its write number KILL_AT (renames, removals, file and
 * stdout writes), or as it exits when KILL_AT is the number of writes. It says on stderr which.
 */
const DIE = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const at = Number(process.env.KILL_AT);
const say = fs.writeSync;
let count = 0;
const die = (what) => { say(2, "KILLED before " + what + "\\n"); process.kill(process.pid, "SIGKILL"); };
for (const name of ["renameSync", "unlinkSync", "rmSync", "writeFileSync", "writeSync"]) {
  const real = fs[name];
  fs[name] = (target, ...rest) => {
    if (name === "writeSync" && target !== 1) return real(target, ...rest);
    if (count++ === at) die(name + " " + (typeof target === "string" ? target.split("/").pop() : target));
    return real(target, ...rest);
  };
}
syncBuiltinESMExports();
process.on("exit", () => { if (count === at) die("exit"); say(2, "WRITES " + count + "\\n"); });`;

function hookStop(c: ReturnType<typeof childFiles>, killAt: number, stopHookActive = false) {
  const hook = spawn(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(DIE)}`, MAIN, "hook", "stop"],
    {
      cwd: c.dir,
      env: {
        PATH: process.env.PATH,
        HOME: c.dir,
        PELEGATE_DATA_DIR: c.dir,
        PELEGATE_CLI_SESSION_ID: SESSION,
        KILL_AT: String(killAt),
        ...c.env,
      },
    },
  );
  let out = "";
  let err = "";
  hook.stdout.on("data", (data) => (out += data));
  hook.stderr.on("data", (data) => (err += data));
  hook.stdin.end(
    JSON.stringify({
      session_id: SESSION,
      last_assistant_message: "the result",
      stop_hook_active: stopHookActive,
    }),
  );
  // The runner's per-test timeout is the guard against a hook that hangs.
  return new Promise<{ out: string; err: string; killed: boolean }>((resolve) =>
    hook.on("close", (_code, signal) => resolve({ out, err, killed: signal === "SIGKILL" })),
  );
}

/** `hook rewake` later than any overdue time; what it printed. */
async function laterRewake(c: ReturnType<typeof childFiles>): Promise<string> {
  const printed: string[] = [];
  await childRewake({
    ctx: {
      env: c.env,
      agentDir: c.dir,
      dataRoot: c.dir,
      cwd: c.dir,
      clock: new FakeClock(Date.now() + 60_000),
      sessionId: SESSION,
    },
    timeoutMs: 0,
    toolsWait: { maxMs: 0, settleMs: 0 },
    err: (text) => printed.push(text),
  });
  return printed.join("\n");
}

function world(t: TestContext, text?: string) {
  const c = childFiles(t);
  if (text !== undefined) c.queues.injections.append({ text, mode: "steer", at: 1 });
  c.queues.marks.noteTurnStarted(Date.now() - 1000);
  return c;
}

/** How many writes the hook makes, from a run that is not killed. */
async function writes(t: TestContext, text?: string): Promise<number> {
  const run = await hookStop(world(t, text), -1);
  return Number(/WRITES (\d+)/.exec(run.err)![1]);
}

test("a blocking hook stop killed at any step leaves its text to be delivered again", async (t) => {
  const total = await writes(t, "ONLY-COPY");
  await Promise.all(
    Array.from({ length: total + 1 }, async (_, step) => {
      const c = world(t, "ONLY-COPY");
      const run = await hookStop(c, step);
      assert.ok(run.killed, `step ${step}: ${run.err}`);
      const at = `step ${step}, ${run.err.trim()}`;
      t.diagnostic(
        `${at}: running=${c.queues.marks.turnRunning()} queued=${c.queues.injections.list().length} pending=${c.queues.injections.has(() => true)}`,
      );
      assert.ok(
        c.queues.injections.has((v) => v.text === "ONLY-COPY"),
        at,
      );
      // A turn still recorded as running is ended by the server, once hc reports the session idle.
      if (c.queues.marks.turnRunning()) c.queues.marks.noteTurnEnded(Date.now());
      assert.match(await laterRewake(c), /ONLY-COPY/, at);
    }),
  );
});

test("a delivered Stop block stays held, is not put back, and is deleted by the next stop", async (t) => {
  const c = world(t, "ONLY-COPY");
  const block = await hookStop(c, -1);
  assert.match(block.out, /"decision":"block".*ONLY-COPY/);
  assert.equal(c.queues.marks.turnRunning(), true);
  assert.equal(
    c.queues.injections.has(() => true),
    true,
    "held while in flight",
  );
  assert.equal(await laterRewake(c), "", "not put back while the continued turn runs");
  c.queues.injections.acknowledge((id) => "what a person typed".includes(id));
  assert.equal(
    c.queues.injections.has(() => true),
    true,
    "no prompt shows its id",
  );
  await hookStop(c, -1, true);
  assert.equal(
    c.queues.injections.has(() => true),
    false,
  );
  assert.equal(c.queues.settled.list().length, 1);
});

test("an end recorded without a stop hook makes the next one leave the block's entries", async (t) => {
  const c = world(t, "ONLY-COPY");
  await hookStop(c, -1);
  c.queues.marks.noteTurnEnded(Date.now()); // the server, for an interrupted continued turn
  c.queues.marks.noteTurnStarted(Date.now() + 1);
  await hookStop(c, -1, true); // a later turn, continued by someone else's stop hook
  assert.equal(
    c.queues.injections.has((v) => v.text === "ONLY-COPY"),
    true,
  );
});

test("a settling hook stop killed at any step never leaves an ended turn without its result", async (t) => {
  const total = await writes(t);
  let settled = 0;
  await Promise.all(
    Array.from({ length: total + 1 }, async (_, step) => {
      const c = world(t);
      const run = await hookStop(c, step);
      assert.ok(run.killed, `step ${step}: ${run.err}`);
      const events = c.queues.settled.list();
      const running = c.queues.marks.turnRunning();
      t.diagnostic(
        `step ${step}, ${run.err.trim()}: running=${running} waiting=${c.queues.marks.waiting()} settled=${events.length}`,
      );
      if (events.length > 0) settled++;
      else assert.equal(running, true, `step ${step}: ended without a result`);
    }),
  );
  assert.ok(settled > 0, "negative control: the later steps have the result on disk");
});
