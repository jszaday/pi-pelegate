// `hook rewake` of a delegated Claude child killed (SIGKILL) before any of the text it delivers
// reaches stderr (#72, #452): the next hook must deliver it. A text that did arrive is confirmed by
// `hook prompt` and is not repeated.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { childPrompt, childRewake, type ChildContext } from "../src/cli/child-main.ts";
import { child } from "./support/cli-process.ts";
import { FakeClock } from "./support/fake-clock.ts";

const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const SESSION = "22222222-2222-4222-8222-222222222222";
/** Longer than the hook waits before it queues a text again that no prompt confirmed. */
const LATER_MS = 60_000;

/**
 * Preloaded into the hook: SIGKILL at its first write of the delivered text, so nothing of it has
 * reached stderr while everything the hook does before that write has happened.
 */
const DIE = `
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
  if (/pelegate: delivered message [0-9a-f]+ follows/.test(String(chunk)))
    process.kill(process.pid, "SIGKILL");
  return write(chunk, ...rest);
};
`;

/** A delegated child's mailbox holding one steer. */
function queued(t: TestContext) {
  const c = child(t);
  c.queues.injections.append({ text: "use tabs", mode: "steer", at: 0 });
  writeFileSync(join(c.mailbox, "claude-tools-listed"), "");
  return c;
}

/** One run of the real `pelegate hook rewake`. */
async function rewake(c: ReturnType<typeof child>, die: boolean) {
  const args: string[] = [];
  if (die) {
    const preload = join(c.dir, "die.mjs");
    writeFileSync(preload, DIE);
    args.push("--import", pathToFileURL(preload).href);
  }
  const hook = spawn(process.execPath, [...args, MAIN, "hook", "rewake"], {
    env: {
      PATH: process.env.PATH,
      HOME: c.dir,
      PELEGATE_DATA_DIR: c.dir,
      PELEGATE_CLI_SESSION_ID: SESSION,
      ...c.env,
    },
  });
  let stderr = "";
  hook.stderr.on("data", (data) => (stderr += data));
  hook.stdin.end("{}");
  // The runner's per-test timeout is the guard against a hook that hangs.
  const signal = await new Promise<string | null>((resolve) =>
    hook.on("close", (_code, s) => resolve(s)),
  );
  return { signal, stderr };
}

/** The next watch, `LATER_MS` from now; what it printed. */
async function laterRewake(c: ReturnType<typeof child>): Promise<string> {
  const clock = new FakeClock(Date.now() + LATER_MS);
  const printed: string[] = [];
  const done = childRewake({
    ctx: context(c, clock),
    timeoutMs: 1,
    toolsWait: { maxMs: 0, settleMs: 0 },
    err: (text) => printed.push(text),
  });
  await clock.advanceAsync(10);
  await done;
  return printed.join("\n");
}

const context = (c: ReturnType<typeof child>, clock: FakeClock): ChildContext => ({
  env: c.env,
  agentDir: c.dir,
  dataRoot: c.dir,
  cwd: c.dir,
  clock,
  sessionId: SESSION,
});

test("a hook killed before it writes leaves the text for the next hook", async (t) => {
  const c = queued(t);
  const first = await rewake(c, true);
  assert.equal(first.signal, "SIGKILL", `setup: killed at the write: ${first.stderr}`);
  assert.doesNotMatch(first.stderr, /use tabs/, "setup: nothing was written");
  assert.match(await laterRewake(c), /use tabs/, "the next hook delivers it");
});

test("control: a text that a prompt confirmed is not delivered again", async (t) => {
  const c = queued(t);
  const first = await rewake(c, false);
  assert.match(first.stderr, /use tabs/);
  childPrompt({
    ctx: context(c, new FakeClock(Date.now())),
    input: { prompt: first.stderr },
    err: (text) => assert.fail(text),
  });
  // The turn that took it in has started, so end it for the next watch to be free to requeue.
  c.queues.marks.noteTurnEnded(Date.now() + 1);
  assert.doesNotMatch(await laterRewake(c), /use tabs/);
});
