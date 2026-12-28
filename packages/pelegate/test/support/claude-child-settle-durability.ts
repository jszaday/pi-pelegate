// The fixture of the claude-child-settle-*.test.ts files (#453): the owner's side of one delegated
// Claude child, and its MCP server either in this process or as its own, so that it can be
// SIGKILLed after each step of handling a finished turn and then restarted.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FileQueue, openClaudeQueues } from "../../src/adapters/claude-queue.ts";
import {
  childPrompt,
  childRewake,
  childStop,
  type ChildContext,
} from "../../src/cli/child-main.ts";
import { openChildMcp } from "../../src/cli/child-mcp.ts";
import { parseHookInput } from "../../src/cli/hook.ts";
import { agentLabels } from "../../src/services/shared/hc-labels.ts";
import { serializeSettings } from "../../src/settings/resolve.ts";
import { type Settings } from "../../src/settings/schema.ts";
import { OWNER_SESSION_ID, SCOPE_ID, TEST_VERSION, serviceWorld } from "./service-harness.ts";
import { waitFor } from "./wait.ts";

export const RUN = "11111111-1111-4111-8111-111111111111";
export const LABEL = "worker";
export const SESSION = "22222222-2222-4222-8222-222222222222";

/** Where the server process kills itself. */
type KillPoint =
  | "before-result"
  | "after-result"
  | "after-state"
  | "after-remove"
  | "before-message"
  | "after-message"
  | "send-retry"
  | "send";

/** The child's MCP server as its own process: real clock, scripted hc. */
const CHILD = `
const src = process.env.SERVER_SRC;
const { openChildMcp } = await import(src + "src/cli/child-mcp.ts");
const { createNodeClock } = await import(src + "src/adapters/node-clock.ts");
const { nodeIds } = await import(src + "src/adapters/host.ts");
const { FileQueue } = await import(src + "src/adapters/claude-queue.ts");
const { FileMailboxStore } = await import(src + "src/store/mailbox.ts");
const { settingsWith } = await import(src + "test/support/store-fixtures.ts");
const { TEST_VERSION } = await import(src + "test/support/service-harness.ts");
const { ctx, term, die, failSends } = JSON.parse(process.env.SERVER);
const at = (point) => { if (die === point) process.kill(process.pid, "SIGKILL"); };
const { append, writeState } = FileMailboxStore.prototype;
FileMailboxStore.prototype.append = async function (mailbox, kind, record) {
  if (kind === "result") at("before-result");
  if (kind === "ownerMessage") at("before-message");
  const stored = await append.call(this, mailbox, kind, record);
  if (kind === "result") at("after-result");
  if (kind === "ownerMessage") at("after-message");
  return stored;
};
FileMailboxStore.prototype.writeState = function (mailbox, state) {
  writeState.call(this, mailbox, state);
  if (state.pendingInterrupt) interrupted = true;
  if (state.completedRequestId && !state.activeRequestId) at("after-state");
};
const remove = FileQueue.prototype.remove;
FileQueue.prototype.remove = function (name) {
  remove.call(this, name);
  if (this.directory.endsWith("claude-settled")) at("after-remove");
};
// "send": the settled queue reads as empty until the interrupt is accepted, so that abort() is what
// hands out the queued settle.
let interrupted = false;
const list = FileQueue.prototype.list;
FileQueue.prototype.list = function () {
  if (die === "send" && !interrupted && this.directory.endsWith("claude-settled")) return [];
  return list.call(this);
};
const queue = FileQueue.prototype.append;
let sends = 0;
FileQueue.prototype.append = function (value) {
  if (this.directory.endsWith("claude-injections")) at("send");
  if (!failSends || !this.directory.endsWith("claude-injections")) return queue.call(this, value);
  // The fourth attempt is some retry delays in: the settled queue was polled before it.
  if (++sends === 4) at("send-retry");
  throw new Error("disk full");
};
const log = (...a) => console.error(...a);
const clock = createNodeClock(); // pelegate-real-time: the server process runs on the real clock
const child = openChildMcp({
  // The settled queue is polled every 250 ms; a shorter interval spares each test that real wait.
  ctx: { ...ctx, clock: { ...clock, setInterval: (fn, ms) => clock.setInterval(fn, Math.min(ms, 20)) } },
  ids: nodeIds,
  logger: { debug() {}, info() {}, warn: log, error: log },
  pelegateVersion: TEST_VERSION,
  settings: settingsWith(),
  hc: { get: async () => term },
  realCwd: () => "/work",
});
const startup = await child.started;
if (startup?.status !== "ready") { log(JSON.stringify(startup)); process.exit(1); }
process.stdout.write("ready\\n");
setInterval(() => {}, 1000); // pelegate-real-time: keeps the server process alive until it is killed
`;

/** What the owner does before launching: mailbox, bootstrap, starting state, the first request. */
export async function fixture(t: TestContext, settings?: Settings) {
  const w = serviceWorld({ startTime: Date.now(), ...(settings ? { settings } : {}) });
  const running: ChildProcess[] = [];
  t.after(async () => {
    for (const p of running) await kill(p);
    w.cleanup();
  });
  const { store } = w;
  const mailbox = store.locate(SCOPE_ID, LABEL);
  const own = {
    version: 1 as const,
    runId: RUN,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
  };
  const term = await w.hc.run({
    argv: ["claude"],
    cwd: "/work",
    env: {},
    labels: agentLabels(own),
    outlive_parent: true,
    no_notify: true,
  });
  const release = store.claim(mailbox);
  store.writeBootstrap(mailbox, {
    ...own,
    pelegateVersion: TEST_VERSION,
    depth: 1,
    definition: "scout",
    allowedDefinitions: [],
    childSessionId: SESSION,
    settings: serializeSettings(w.settings),
  });
  const requestId = w.ids.uuid();
  store.writeState(mailbox, {
    ...own,
    coreId: "fake-core",
    terminalId: term.address,
    piSessionId: SESSION,
    definition: "scout",
    cwd: "/work",
    depth: 1,
    lifecycle: "starting",
    activeRequestId: requestId,
    updatedAt: w.clock.now(),
  });
  release();
  await store.append(mailbox, "request", {
    ...own,
    id: requestId,
    createdAt: w.clock.now(),
    kind: "request",
    text: "do the thing",
  });
  const ctx: ChildContext = {
    env: {
      PELEGATE_CHILD: "1",
      PELEGATE_CHILD_TURN_HOOKS: "1",
      PELEGATE_WATCH_BACKSTOP_MS: "10000",
      PELEGATE_MAILBOX: mailbox,
      PELEGATE_RUN_ID: RUN,
      PELEGATE_OWNER_SESSION_ID: OWNER_SESSION_ID,
      PELEGATE_SCOPE: SCOPE_ID,
      PELEGATE_LABEL: LABEL,
      PELEGATE_DEPTH: "1",
      PELEGATE_DEFINITION: "scout",
      PELEGATE_ALLOWED_DEFINITIONS: "",
    },
    agentDir: w.dir,
    dataRoot: w.dir,
    cwd: "/work",
    clock: w.clock,
    sessionId: SESSION,
    terminalId: term.address,
  };
  const queues = openClaudeQueues(join(w.dir, "mailboxes"), mailbox);

  /** Starts the server process and waits until it has started up. */
  const spawnServer = async (die?: KillPoint, failSends = false) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", CHILD], {
      env: {
        ...process.env,
        SERVER_SRC: new URL("../../", import.meta.url).href,
        SERVER: JSON.stringify({
          ctx: { ...ctx, clock: undefined },
          term,
          die,
          failSends,
        }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.push(p);
    let err = "";
    p.stderr!.on("data", (d) => (err += d));
    await new Promise<void>((resolve, reject) => {
      p.stdout!.on("data", (d) => String(d).includes("ready") && resolve());
      p.on("exit", (code) => reject(new Error(`server exited ${code}: ${err}`)));
    });
    return p;
  };
  const died = async (p: ChildProcess) => {
    await waitFor(() => p.signalCode !== null, {
      what: "the server to kill itself",
    });
    assert.equal(p.signalCode, "SIGKILL", "setup: the server was killed");
  };
  /** A new server over the same mailbox, in this process. */
  const open = () => {
    const child = openChildMcp({
      ctx,
      ids: { ...w.ids, uuid: () => randomUUID() },
      logger: w.logger,
      pelegateVersion: TEST_VERSION,
      settings: w.settings,
      hc: w.hc,
      realCwd: () => "/work",
    });
    t.after(() => child.close());
    return child;
  };
  const restart = async () => {
    const child = open();
    assert.equal((await child.started)?.status, "ready", "setup: the restarted server is ready");
    return child;
  };
  /** Reads the settled queue until it is empty, as the server's poll does. */
  const drain = async (child: ReturnType<typeof open>) => {
    await waitFor(
      async () => {
        await w.clock.advanceAsync(300);
        await child.runtime.whenIdle();
        return queues.settled.list().length === 0;
      },
      { what: "the settled queue to empty" },
    );
  };
  /** The queued text enters the conversation: `hook rewake` prints it, `hook prompt` takes it. */
  const take = async () => {
    let printed = "";
    const done = childRewake({
      ctx,
      timeoutMs: 1,
      toolsWait: { maxMs: 0, settleMs: 0 },
      err: (text) => (printed += text),
    });
    await w.clock.advanceAsync(10);
    await done;
    childPrompt({
      ctx,
      input: { prompt: printed },
      err: (message) => assert.fail(message),
    });
  };
  /** A turn ends: `hook stop` queues the settle event. */
  const stop = async (
    text: string,
    err: (message: string) => void = (message) => assert.fail(message),
  ) => {
    await w.clock.advanceAsync(1);
    childStop({
      ctx,
      input: parseHookInput(JSON.stringify({ session_id: SESSION, last_assistant_message: text })),
      err,
    });
  };
  /** The owner sends another request. */
  const append = (id: string, text: string) =>
    store.append(mailbox, "request", {
      version: 1,
      runId: RUN,
      ownerSessionId: OWNER_SESSION_ID,
      scopeId: SCOPE_ID,
      label: LABEL,
      id,
      createdAt: w.clock.now(),
      kind: "request",
      text,
    });
  /** The owner interrupts the first request. */
  const interrupt = (text: string) =>
    store.append(mailbox, "interrupt", {
      ...own,
      id: w.ids.uuid(),
      createdAt: w.clock.now(),
      kind: "interrupt",
      requestId,
      text,
    });
  const records = (kind: "result" | "ownerMessage") =>
    store.list(mailbox, [kind]).map((s) => s.record as { text?: string; requestId: string });
  const results = () => records("result").map((r) => r.text);
  const messages = () => records("ownerMessage").map((r) => r.text!);
  return {
    w,
    mailbox,
    ctx,
    queues,
    own,
    requestId,
    append,
    interrupt,
    spawnServer,
    died,
    open,
    restart,
    drain,
    take,
    stop,
    results,
    messages,
  };
}

export async function kill(p: ChildProcess): Promise<void> {
  if (p.exitCode !== null || p.signalCode !== null) return;
  const closed = once(p, "close");
  p.kill("SIGKILL");
  await closed;
}

/** Lets the server poll and retry `times`, without waiting for the queue to empty. */
export async function passes(
  f: Awaited<ReturnType<typeof fixture>>,
  child: ReturnType<Awaited<ReturnType<typeof fixture>>["open"]>,
  times: number,
) {
  for (let i = 0; i < times; i++) {
    await f.w.clock.advanceAsync(f.w.settings.mailbox.childRetryMs);
    await child.runtime.whenIdle();
  }
}

/** A turn that ended before the server saw an interrupt for it, both waiting for the next server. */
export async function endedAndInterrupted(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  await kill(await f.spawnServer());
  await f.take();
  await f.stop("the answer");
  await f.interrupt("do this instead");
}

/** A turn after the first one, with the server SIGKILLed at `die` while it handles it. */
export function lateTurnKilled(die: "before-message" | "after-message" | "after-remove"): void {
  test(`a late turn is reported once when the server is killed ${die}`, async (t) => {
    const f = await fixture(t);
    const first = await f.spawnServer();
    await f.take();
    await f.stop("the answer");
    await waitFor(() => f.queues.settled.list().length === 0 && f.results().length === 1, {
      what: "the first turn to be handled",
    });
    await kill(first);
    const server = await f.spawnServer(die);
    await f.stop("one more thing");
    await f.died(server);
    const child = await f.restart();
    await f.drain(child);
    assert.equal(f.messages().length, 1);
    assert.match(f.messages()[0]!, /one more thing$/);
    assert.deepEqual(f.results(), ["the answer"]);
  });
}

/** Makes every text to the session fail until the returned function is called. */
export function failSends(t: TestContext): () => void {
  const append = FileQueue.prototype.append;
  let fail = true;
  t.mock.method(FileQueue.prototype, "append", function (this: FileQueue<unknown>, value: unknown) {
    if (fail && this.directory.endsWith("claude-injections")) throw new Error("disk full");
    return append.call(this, value);
  });
  return () => (fail = false);
}

/** The texts queued for the session. */
export const queued = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.queues.injections.list().map((entry) => entry.value.text);
