// A text that `hook rewake` has claimed and not yet delivered holds the turn's result (#127): the
// Stop hook no longer lists it, so only the MCP server can keep that result from the owner.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SESSION, fixture, passes } from "./support/claude-child-settle-durability.ts";

const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
/** Longer than the hook waits before it queues a text again that no prompt confirmed. */
const LATER_MS = 60_000;

/** A child in the turn that took its request in, with a steer queued since. */
async function running(t: TestContext) {
  const f = await fixture(t);
  const server = await f.restart();
  await f.take();
  await passes(f, server, 1);
  f.queues.injections.append({ text: "use tabs", mode: "steer", at: f.w.clock.now() });
  return { f, server };
}

/** The turn ends without the steer; nothing may reach the owner, however long the server looks. */
async function stopHeld({ f, server }: Awaited<ReturnType<typeof running>>) {
  await f.stop("before the steer");
  await passes(f, server, 3);
  assert.deepEqual(f.results(), [], "held");
}

/** The steer's own turn ends: its report is the only result. */
async function oneResult({ f, server }: Awaited<ReturnType<typeof running>>) {
  await passes(f, server, 3);
  assert.deepEqual(f.results(), [], "not sent by the text entering");
  await f.stop("after the steer");
  await f.drain(server);
  assert.deepEqual(f.results(), ["after the steer"]);
}

for (const restarted of [false, true])
  test(`claimed, Stop, print${restarted ? ", with a server restart after Stop" : ""}`, async (t) => {
    const run = await running(t);
    const { f } = run;
    const { injections } = f.queues;
    const claim = injections.claim(injections.list()[0]!.name)!;
    await stopHeld(run);
    if (restarted) {
      await run.server.close();
      run.server = await f.restart();
      await passes(f, run.server, 3);
      assert.deepEqual(f.results(), [], "held by the new server");
    }
    // Put back only to be printed: `take` claims it again, prints it and runs `hook prompt`.
    injections.release(claim, "restore");
    await f.take();
    await oneResult(run);
  });

/** The real `hook rewake`, SIGKILLed at its write of the text: claimed, never printed. */
async function killedRewake(t: TestContext, { f }: Awaited<ReturnType<typeof running>>) {
  const preload = join(f.w.dir, "die.mjs");
  writeFileSync(
    preload,
    `const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
  if (/delivered message/.test(String(chunk))) process.kill(process.pid, "SIGKILL");
  return write(chunk, ...rest);
};`,
  );
  writeFileSync(join(f.mailbox, "claude-tools-listed"), "");
  const hook = spawn(
    process.execPath,
    ["--import", pathToFileURL(preload).href, MAIN, "hook", "rewake", "--timeout-ms", "5000"],
    {
      env: {
        PATH: process.env.PATH,
        HOME: f.w.dir,
        PELEGATE_DATA_DIR: f.w.dir,
        PELEGATE_CLI_SESSION_ID: SESSION,
        PELEGATE_CHILD: "1",
        PELEGATE_CHILD_TURN_HOOKS: "1",
        PELEGATE_WATCH_BACKSTOP_MS: "10000",
        PELEGATE_MAILBOX: f.mailbox,
        PELEGATE_RUN_ID: f.own.runId,
        PELEGATE_OWNER_SESSION_ID: f.own.ownerSessionId,
        PELEGATE_SCOPE: f.own.scopeId,
        PELEGATE_LABEL: f.own.label,
        PELEGATE_DEPTH: "1",
        PELEGATE_DEFINITION: "scout",
        PELEGATE_ALLOWED_DEFINITIONS: "",
      },
    },
  );
  // For a hook that never reaches the kill; on Node 22 only its own timeout ends it if the file's does.
  t.after(() => hook.kill("SIGKILL"));
  let stderr = "";
  hook.stderr.on("data", (data) => (stderr += data));
  hook.stdin.end("{}");
  const signal = await new Promise((resolve) => hook.on("close", (_code, s) => resolve(s)));
  assert.equal(signal, "SIGKILL", `setup: killed at the write: ${stderr}`);
  assert.doesNotMatch(stderr, /use tabs/, "setup: nothing was written");
}

test("a rewake killed before it prints: held until the next one delivers", async (t) => {
  const run = await running(t);
  const { f } = run;
  await killedRewake(t, run);
  await stopHeld(run);
  await f.w.clock.advanceAsync(LATER_MS);
  await f.take();
  await oneResult(run);
});
