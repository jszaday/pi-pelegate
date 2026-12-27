// Delegated Claude child: the real `pelegate` entry point in real processes.
// The model, the harness and the two switches that must make these fail: support/claude-child-delegation.ts.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openChildWake } from "../src/adapters/claude-owner-notifier.ts";
import { childRewake } from "../src/cli/child-main.ts";
import { child as childFiles, pelegate } from "./support/cli-process.ts";
import { KINDS } from "../src/kinds/registry.ts";
import type { Env } from "../src/ports/runtime.ts";
import { serializeSettings } from "../src/settings/resolve.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { TEST_VERSION, serviceWorld } from "./support/service-harness.ts";
import { WireServer } from "./support/rpc-server.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { shortRoot } from "./support/short-root.ts";
import { SESSION, NO_TOOLS_WAIT, harness } from "./support/claude-child-delegation.ts";

test("wiring: the real `pelegate mcp` of a child with a bootstrap record serves the owner tools", (t) => {
  const c = childFiles(t);
  const w = serviceWorld();
  t.after(() => w.cleanup());
  const store = new FileMailboxStore({
    mailboxRoot: join(c.dir, "mailboxes"),
    peersRoot: join(c.dir, "peers"),
    locksDir: join(c.dir, "locks"),
    kinds: KINDS,
    settings: () => w.settings,
    clock: w.clock,
  });
  const release = store.claim(c.mailbox);
  store.writeBootstrap(c.mailbox, {
    version: 1,
    pelegateVersion: TEST_VERSION,
    runId: c.env.PELEGATE_RUN_ID,
    ownerSessionId: "owner",
    scopeId: "owner",
    label: "worker",
    depth: 1,
    definition: "default",
    allowedDefinitions: ["generalist"],
    settings: serializeSettings(w.settings),
  });
  release();
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ]
    .map((frame) => `${JSON.stringify(frame)}\n`)
    .join("");
  const served = pelegate(t, ["mcp"], { dir: c.dir, env: c.env, input });
  assert.equal(served.status, 0, served.stderr);
  assert.match(served.stdout, /"delegate_agent"/);
  assert.ok(served.loaded.includes("cli/owner-main.ts"));
});

// Real processes, so the clock is the system's: each wait is for an event, bounded by `within` only
// so that a hang fails.
const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));

const WITHIN_MS = 8000;

function within<T>(what: string, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    // pelegate-real-time: hang guard on events from real processes, not a timing assertion
    timer = setTimeout(() => reject(new Error(`never happened: ${what}`)), WITHIN_MS);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Starts the real entry point with only the given environment: an empty PATH, so no real hc. */
function launch(t: TestContext, args: string[], env: Env, home: string, preload: string[] = []) {
  const child = spawn(process.execPath, [...preload, MAIN, ...args], {
    env: { ...env, HOME: home, PATH: "" } as Record<string, string>,
  });
  t.after(() => void child.kill("SIGKILL"));
  const out = { stdout: "", stderr: "" };
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  return { child, out, exited };
}

function capture(run: { child: ChildProcess; out: { stdout: string; stderr: string } }) {
  run.child.stdout!.on("data", (chunk) => (run.out.stdout += chunk));
  run.child.stderr!.on("data", (chunk) => (run.out.stderr += chunk));
}

const HOOK_INPUT = JSON.stringify({ session_id: SESSION, last_assistant_message: "done" });

/** A child's data root with one queued text and the tools listed, so a watch reads at once. */
function queued(t: TestContext, text: string) {
  const c = childFiles(t);
  c.queues.injections.append({ text, mode: "prompt", at: Date.now() });
  writeFileSync(join(c.mailbox, "claude-tools-listed"), "");
  return { ...c, env: { ...c.env, PELEGATE_DATA_DIR: c.dir, PELEGATE_CLI_SESSION_ID: SESSION } };
}

test("real processes: `hook stop` and `hook rewake` of one Stop event deliver a text once between them", async (t) => {
  const c = queued(t, "ONE-TEXT");
  const stop = launch(t, ["hook", "stop"], c.env, c.dir);
  const rewake = launch(t, ["hook", "rewake"], c.env, c.dir);
  for (const hook of [stop, rewake]) {
    capture(hook);
    hook.child.stdin!.end(HOOK_INPUT);
  }
  assert.equal((await within("hook stop exits", stop.exited)).code, 0, stop.out.stderr);
  const blocked = stop.out.stdout.includes("ONE-TEXT");
  // A stop that blocked holds the text, so give the watch a second one: its exit is then the event
  // that shows what else it read.
  if (blocked) c.queues.injections.append({ text: "NEXT-TEXT", mode: "prompt", at: Date.now() });
  assert.equal((await within("hook rewake exits", rewake.exited)).code, 2);
  assert.notEqual(rewake.out.stderr.includes("ONE-TEXT"), blocked, "delivered by exactly one");
  t.diagnostic(`delivered by ${blocked ? "hook stop" : "hook rewake"}`);
});

test("real processes: `hook rewake` killed between printing and exiting loses nothing", async (t) => {
  // Larger than a pipe holds, so the hook cannot finish writing while nothing reads it.
  const text = `BIG-TEXT ${"x".repeat(200_000)}`;
  const c = queued(t, text);
  const rewake = launch(t, ["hook", "rewake"], c.env, c.dir);
  rewake.child.stdin!.end(HOOK_INPUT);
  await within(
    "the hook starts printing",
    new Promise((resolve) => rewake.child.stderr!.once("readable", resolve)),
  );
  rewake.child.kill("SIGKILL");
  rewake.child.stderr!.resume();
  assert.equal((await within("the kill", rewake.exited)).signal, "SIGKILL", "had not exited");
  assert.ok(
    c.queues.injections.has((entry) => entry.text === text),
    "still pending",
  );

  let printed = "";
  // Past the wait before an unseen text is queued again.
  const clock = new FakeClock(Date.now() + 60_000);
  const done = childRewake({
    ctx: {
      env: c.env,
      agentDir: c.dir,
      dataRoot: c.dir,
      cwd: "/work",
      sessionId: SESSION,
      clock,
    },
    timeoutMs: 2000,
    toolsWait: NO_TOOLS_WAIT,
    err: () => {},
    deliver: (x) => (printed += x),
  });
  await clock.advanceAsync(10);
  assert.equal(await done, 2);
  assert.ok(printed.includes(text), "printed again");
});

test("real processes: a server killed between queueing a report and its processed mark loses nothing", async (t) => {
  const manifest = fileURLToPath(new URL("../package.json", import.meta.url));
  const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };
  const h = await harness(t, openChildWake, { version });
  await h.begin();
  const a = await h.delegate("kid-a");
  await h.stop("waiting on kid-a");
  await h.server().child.close();
  const id = await h.report(a, "REPORT-A");
  const mailboxModule = new URL("../src/store/mailbox.ts", import.meta.url).href;
  const die = `import { FileMailboxStore } from "${mailboxModule}";
    const mark = FileMailboxStore.prototype.markProcessed;
    FileMailboxStore.prototype.markProcessed = function (mailbox, direction, record) {
      if (record === "${id}") process.kill(process.pid, "SIGKILL");
      return mark.call(this, mailbox, direction, record);
    };`;
  // The server proves its identity to a wire-level hc that knows this child's terminal and its own.
  const hc = await WireServer.start();
  t.after(() => hc.stop());
  const terminal = await h.w.hc.get(h.ctx.terminalId!);
  const listed = await h.w.hc.list({});
  hc.on("terminal.get", () => terminal);
  hc.on("terminal.list", () => listed);
  const server = launch(
    t,
    ["mcp"],
    {
      ...h.ctx.env,
      PELEGATE_DATA_DIR: h.ctx.dataRoot,
      PELEGATE_CLI_SESSION_ID: SESSION,
      HC_TERMINAL_SOCKET: hc.socketPath,
      HC_TERMINAL_ID: h.ctx.terminalId,
    },
    shortRoot(t), // the home directory, short enough for a socket path under it
    ["--import", `data:text/javascript,${encodeURIComponent(die)}`],
  );
  capture(server);
  const end = await within("the server reaches the mark", server.exited).catch((error: Error) => {
    throw new Error(`${error.message}: ${server.out.stderr}`);
  });
  assert.equal(end.signal, "SIGKILL", server.out.stderr);
  assert.equal(h.store.isProcessed(a.mailbox, "owner", id), false);
  await h.start();
  await h.until(() => h.store.isProcessed(a.mailbox, "owner", id), "redelivered");
  await h.rewake();
  await h.stop("final");
  const { lost, repeated, early } = h.metrics();
  assert.deepEqual({ lost, early }, { lost: 0, early: 0 });
  assert.ok(repeated <= 1, "a repeat is allowed");
  assert.deepEqual(
    h.results().map((r) => r.text),
    ["final"],
  );
});
