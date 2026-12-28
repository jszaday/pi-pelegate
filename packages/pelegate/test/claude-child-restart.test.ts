// A queued request, steer or reply outlives its MCP server process (#451): the next server over the
// same mailbox must not drop what no hook has delivered yet. The first server is a real process, so
// that it can be killed.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  OWNER_SESSION_ID,
  SCOPE_ID,
  TEST_VERSION,
  serviceWorld,
} from "./support/service-harness.ts";
import { waitFor } from "./support/wait.ts";
import { openClaudeQueues } from "../src/adapters/claude-queue.ts";
import { childPrompt, childRewake, childStop, type ChildContext } from "../src/cli/child-main.ts";
import { openChildMcp } from "../src/cli/child-mcp.ts";
import { parseHookInput } from "../src/cli/hook.ts";
import type { Env } from "../src/ports/runtime.ts";
import { agentLabels } from "../src/services/shared/hc-labels.ts";
import { serializeSettings } from "../src/settings/resolve.ts";

const RUN = "11111111-1111-4111-8111-111111111111";
const LABEL = "worker";
const SESSION = "22222222-2222-4222-8222-222222222222";

/** The child's MCP server as its own process, so it can be SIGKILLed. Real clock, scripted hc. */
const CHILD = `
const src = process.env.REPRO_SRC;
const { openChildMcp } = await import(src + "src/cli/child-mcp.ts");
const { createNodeClock } = await import(src + "src/adapters/node-clock.ts");
const { nodeIds } = await import(src + "src/adapters/host.ts");
const { settingsWith } = await import(src + "test/support/store-fixtures.ts");
const { TEST_VERSION } = await import(src + "test/support/service-harness.ts");
const { ctx, term, ask } = JSON.parse(process.env.REPRO);
const log = (...a) => console.error(...a);
const child = openChildMcp({
  ctx: { ...ctx, clock: createNodeClock() },
  ids: nodeIds,
  logger: { debug() {}, info() {}, warn: log, error: log },
  pelegateVersion: TEST_VERSION,
  settings: settingsWith(),
  hc: { get: async () => term },
  realCwd: () => "/work",
});
const startup = await child.started;
if (startup?.status !== "ready") { log(JSON.stringify(startup)); process.exit(1); }
if (ask) await child.tools.find((t) => t.name === "await_owner").call({ question: "which db?" });
process.stdout.write("ready\\n");
setInterval(() => {}, 1000);
`;

/** What the owner does before launching: mailbox, bootstrap, starting state, the first request. */
async function fixture(t: TestContext) {
  const w = serviceWorld({ startTime: Date.now() });
  const running: ChildProcess[] = [];
  t.after(async () => {
    for (const p of running) await kill(p);
    w.cleanup();
  });
  const { store } = w;
  const mailbox = store.locate(SCOPE_ID, LABEL);
  const term = await w.hc.run({
    argv: ["claude"],
    cwd: "/work",
    env: {},
    labels: agentLabels({
      runId: RUN,
      ownerSessionId: OWNER_SESSION_ID,
      scopeId: SCOPE_ID,
      label: LABEL,
    }),
    outlive_parent: true,
    no_notify: true,
  });
  const release = store.claim(mailbox);
  const own = {
    version: 1 as const,
    runId: RUN,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
  };
  store.writeBootstrap(mailbox, {
    ...own,
    pelegateVersion: TEST_VERSION,
    depth: 1,
    definition: "scout",
    allowedDefinitions: ["scout"],
    childSessionId: SESSION,
    settings: serializeSettings(w.settings),
  });
  store.writeState(mailbox, {
    ...own,
    coreId: "fake-core",
    terminalId: term.address,
    piSessionId: SESSION,
    definition: "scout",
    cwd: "/work",
    depth: 1,
    lifecycle: "starting",
    activeRequestId: w.ids.uuid(),
    updatedAt: w.clock.now(),
  });
  release();
  const base = () => ({ ...own, id: randomUUID(), createdAt: Date.now() });
  const requestId = store.readState(mailbox)!.activeRequestId!;
  await store.append(mailbox, "request", {
    ...base(),
    id: requestId,
    kind: "request",
    text: "do the thing",
  });
  const env: Env = {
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
    PELEGATE_ALLOWED_DEFINITIONS: "scout",
  };
  const ctx: ChildContext = {
    env,
    agentDir: w.dir,
    dataRoot: w.dir,
    cwd: "/work",
    clock: w.clock,
    sessionId: SESSION,
    terminalId: term.address,
  };
  const queues = openClaudeQueues(join(w.dir, "mailboxes"), mailbox);

  /** Starts the MCP server process and waits until it has started up. */
  const spawnServer = async (o: { ask?: boolean } = {}) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", CHILD], {
      env: {
        ...process.env,
        REPRO_SRC: new URL("../", import.meta.url).href,
        REPRO: JSON.stringify({
          ctx: { ...ctx, clock: undefined },
          term,
          ...o,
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
  /** A new MCP server over the same mailbox, in this process. */
  const restart = async () => {
    const child = openChildMcp({
      ctx,
      ids: w.ids,
      logger: w.logger,
      pelegateVersion: TEST_VERSION,
      settings: w.settings,
      hc: w.hc,
      realCwd: () => "/work",
    });
    t.after(() => child.close());
    assert.equal((await child.started)?.status, "ready", "setup: the restarted server is ready");
    return child;
  };
  /** One run of `hook rewake`; returns what it delivered, "" when nothing is queued. */
  const rewake = async () => {
    let text = "";
    const done = childRewake({
      ctx,
      timeoutMs: 1,
      toolsWait: { maxMs: 0, settleMs: 0 },
      err: (x) => (text += x),
    });
    await w.clock.advanceAsync(10);
    await done;
    return text;
  };
  return {
    w,
    ctx,
    mailbox,
    queues,
    requestId,
    base,
    spawnServer,
    restart,
    rewake,
  };
}

async function kill(p: ChildProcess): Promise<void> {
  if (p.exitCode !== null || p.signalCode !== null) return;
  const closed = once(p, "close");
  p.kill("SIGKILL");
  await closed;
}

type F = Awaited<ReturnType<typeof fixture>>;

/** Brings the server to the point where `text` is queued for Claude Code and marked processed. */
async function queued(f: F, what: "request" | "steer" | "reply") {
  const server = await f.spawnServer({ ask: what === "reply" });
  if (what === "request") return { server, text: /do the thing/ };
  const delivered = await f.rewake();
  assert.match(delivered, /do the thing/, "setup: the request was delivered");
  // Claude Code takes it in; until then the result of a turn is held.
  childPrompt({ ctx: f.ctx, input: { prompt: delivered }, err: () => {} });
  if (what === "steer")
    await f.w.store.append(f.mailbox, "steer", {
      ...f.base(),
      kind: "steer",
      requestId: f.requestId,
      text: "use tabs",
    });
  else {
    childStop({
      ctx: f.ctx,
      input: parseHookInput(
        JSON.stringify({
          session_id: SESSION,
          last_assistant_message: "asked",
        }),
      ),
      err: () => {},
    });
    await waitFor(() => f.w.store.readState(f.mailbox)!.lifecycle === "awaiting-owner", {
      what: "the turn to settle",
    });
    const ask = f.w.store.list(f.mailbox, ["ask"])[0]!.record;
    await f.w.store.append(f.mailbox, "reply", {
      ...f.base(),
      kind: "reply",
      requestId: f.requestId,
      askId: ask.id,
      text: "use tabs",
    });
  }
  await waitFor(() => f.queues.injections.list().length === 1, { what: "the injection" });
  return { server, text: /use tabs/ };
}

for (const what of ["steer", "reply", "request"] as const) {
  test(`control: a queued ${what} is delivered when the server is not restarted`, async (t) => {
    const f = await fixture(t);
    const { text } = await queued(f, what);
    const record = f.w.store.list(f.mailbox, [what])[0]!.record;
    await waitFor(() => f.w.store.isProcessed(f.mailbox, "child", record.id), {
      what: "the processed mark",
    });
    assert.match(await f.rewake(), text);
  });

  test(`a queued ${what} survives a killed and restarted server`, async (t) => {
    const f = await fixture(t);
    const { server, text } = await queued(f, what);
    const record = f.w.store.list(f.mailbox, [what])[0]!.record;
    await waitFor(() => f.w.store.isProcessed(f.mailbox, "child", record.id), {
      what: "the processed mark",
    });
    await kill(server);
    assert.equal(f.queues.injections.list().length, 1, "setup: still queued after the kill");
    await f.restart();
    assert.match(await f.rewake(), text, `the ${what} is delivered after the restart`);
  });
}

test("a queued steer survives a restart that closes the old server cleanly", async (t) => {
  const f = await fixture(t);
  const first = await f.restart();
  assert.match(await f.rewake(), /do the thing/);
  await f.w.store.append(f.mailbox, "steer", {
    ...f.base(),
    kind: "steer",
    requestId: f.requestId,
    text: "use tabs",
  });
  await first.runtime.poll();
  assert.equal(f.queues.injections.list().length, 1, "setup: queued");
  await first.close();
  assert.equal(f.queues.injections.list().length, 1, "setup: still queued after the close");
  await f.restart();
  assert.match(await f.rewake(), /use tabs/, "the steer is delivered after the restart");
});
