import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  OWNER_SESSION_ID,
  SCOPE_ID,
  TEST_VERSION,
  serviceWorld,
} from "../../test/support/service-harness.ts";
import { openClaudeQueues } from "../adapters/claude-queue.ts";
import { KINDS } from "../kinds/registry.ts";
import type { Env } from "../ports/runtime.ts";
import { serializeSettings } from "../settings/resolve.ts";
import { agentLabels } from "../services/shared/hc-labels.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { createJournalNotifier } from "../store/journal-notifier.ts";
import { readJournal } from "../../test/support/journal-notices.ts";
import { child as childProcess, pelegate } from "../../test/support/cli-process.ts";
import { claimProcessLock } from "../store/lock.ts";
import { STOP_BLOCK_LIMIT, blockStopOnInjections, waitForInjection } from "./child-hook.ts";
import { openChildWake } from "../adapters/claude-owner-notifier.ts";
import { childPrompt, childRewake, childStop, type ChildContext } from "./child-main.ts";
import { openChildMcp, watchChildShutdown } from "./child-mcp.ts";
import { parseHookInput } from "./hook.ts";
import { createMcpServer, serveLines } from "./mcp.ts";

const RUN = "11111111-1111-4111-8111-111111111111";
const LABEL = "worker";
const SESSION = "22222222-2222-4222-8222-222222222222";

/** What `blockStopOnInjections` is given about the turn, for the tests that call it alone. */
const BLOCK = { deliveryId: "abc", at: 1, recordTurnEnded: () => {} };

/** What the owner does before launching: mailbox, bootstrap, starting state, the first request. */
async function fixture(t: TestContext, options: { request?: boolean } = {}) {
  const w = serviceWorld();
  const agentDir = mkdtempSync(join(tmpdir(), "pelegate-claude-child-"));
  t.after(() => {
    w.cleanup();
    rmSync(agentDir, { recursive: true, force: true });
  });
  const mailboxRoot = join(agentDir, "pelegate", "mailboxes");
  const store = new FileMailboxStore({
    mailboxRoot,
    peersRoot: join(agentDir, "pelegate", "peers"),
    locksDir: join(agentDir, "pelegate", "locks"),
    kinds: KINDS,
    settings: () => w.settings,
    clock: w.clock,
  });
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
  store.writeBootstrap(mailbox, {
    version: 1,
    pelegateVersion: TEST_VERSION,
    runId: RUN,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
    depth: 1,
    definition: "scout",
    allowedDefinitions: ["scout"],
    childSessionId: SESSION,
    settings: serializeSettings(w.settings),
  });
  store.writeState(mailbox, {
    version: 1,
    runId: RUN,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
    coreId: "core-1",
    piSessionId: SESSION,
    definition: "scout",
    cwd: "/work",
    depth: 1,
    lifecycle: "starting",
    updatedAt: w.clock.now(),
  });
  release();
  let n = 0;
  const base = () => ({
    version: 1 as const,
    id: w.ids.uuid(),
    runId: RUN,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
    createdAt: w.clock.now() + n++,
  });
  let requestId = "";
  if (options.request !== false) {
    const r = { ...base(), kind: "request" as const, text: "do the thing" };
    await store.append(mailbox, "request", r);
    requestId = r.id;
  }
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
    agentDir,
    dataRoot: join(agentDir, "pelegate"),
    cwd: "/work",
    clock: w.clock,
    sessionId: SESSION,
    terminalId: term.address,
  };
  const queues = openClaudeQueues(mailboxRoot, mailbox);
  const open = (
    patch: Partial<ChildContext> = {},
    extra: Pick<Parameters<typeof openChildMcp>[0], "notices"> = {},
  ) => {
    const child = openChildMcp({
      ctx: { ...ctx, ...patch },
      ids: w.ids,
      logger: w.logger,
      pelegateVersion: TEST_VERSION,
      settings: w.settings,
      hc: w.hc,
      realCwd: () => "/work",
      ...extra,
    });
    t.after(() => child.close());
    return child;
  };
  return { w, ctx, store, mailbox, queues, requestId, open, base, mailboxRoot };
}

/** For rewake tests that are not about the tool-list hold. */
const NO_TOOLS_WAIT = { maxMs: 0, settleMs: 0 };

const stopPayload = (extra: Record<string, unknown> = {}) =>
  parseHookInput(
    JSON.stringify({
      session_id: SESSION,
      transcript_path: "/t/s.jsonl",
      last_assistant_message: "all done",
      stop_hook_active: false,
      ...extra,
    }),
  );

test("child-mode MCP lists the child tools and whoami, and hides the peer tools", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  const names = child.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ["attach_handoff", "await_owner", "notify_owner", "whoami"]);
  assert.ok(!names.includes("list_peers") && !names.includes("message_peer"));
});

test("start() injects the request into the queue and leaves the session busy", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  const startup = await child.started;
  assert.equal(startup?.status, "ready");
  const queued = f.queues.injections.list();
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.value.mode, "prompt");
  assert.match(queued[0]!.value.text, /do the thing/);
  assert.equal(child.session.isIdle(), false);
  assert.equal(f.store.readState(f.mailbox)!.lifecycle, "accepted");
});

test("hook rewake in child mode prints the queued text, keeps it in flight, and exits 2", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  const dir = f.queues.injections.directory;
  const seen: { text: string; held: number }[] = [];
  const code = await childRewake({
    ctx: f.ctx,
    timeoutMs: 5000,
    toolsWait: NO_TOOLS_WAIT,
    err: (text) =>
      seen.push({
        text,
        held: readdirSync(dir).filter((n) => n.includes(".flight-")).length,
      }),
  });
  assert.equal(code, 2);
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.text, /do the thing/);
  assert.equal(seen[0]!.held, 1, "the entry is in flight at print time");
  assert.equal(readdirSync(dir).length, 1, "and stays until the prompt hook shows it");
  childPrompt({ ctx: f.ctx, input: { prompt: seen[0]!.text }, err: () => {} });
  assert.equal(readdirSync(dir).length, 0);
});

test("hook rewake in child mode exits 0 on timeout and prints nothing", async (t) => {
  const f = await fixture(t, { request: false });
  const out: string[] = [];
  const done = childRewake({
    ctx: f.ctx,
    timeoutMs: 1000,
    toolsWait: NO_TOOLS_WAIT,
    err: (text) => out.push(text),
  });
  await f.w.clock.advanceAsync(1100);
  assert.equal(await done, 0);
  assert.deepEqual(out, []);
});

test("hook rewake keeps the entry when printing fails", async (t) => {
  const f = await fixture(t, { request: false });
  f.queues.injections.append({ text: "keep me", mode: "steer", at: 1 });
  await assert.rejects(
    childRewake({
      ctx: f.ctx,
      timeoutMs: 1000,
      toolsWait: NO_TOOLS_WAIT,
      err: () => {
        throw new Error("stderr closed");
      },
    }),
    /stderr closed/,
  );
  assert.equal(f.queues.injections.list().length, 1);
});

test("hook stop writes a settled event and the runtime writes a completed result", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  f.queues.injections.clear(); // hook rewake delivered the first request
  childStop({ ctx: f.ctx, input: stopPayload(), err: () => {} });
  assert.equal(f.queues.settled.list().length, 1);
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  const results = f.store.list(f.mailbox, ["result"]).map((s) => s.record);
  assert.equal(results.length, 1);
  const result = results[0]!;
  assert.equal(result.kind === "result" && result.outcome, "completed");
  assert.equal(result.kind === "result" && result.text, "all done");
  assert.equal(f.store.readState(f.mailbox)!.lifecycle, "settled");
  assert.equal(child.session.isIdle(), true);
  assert.equal(f.queues.settled.list().length, 0, "the event is consumed");
});

test("hook stop blocks the stop with queued injections and records no settle", async (t) => {
  const f = await fixture(t, { request: false });
  f.queues.injections.append({ text: "use tabs", mode: "steer", at: 1 });
  f.queues.injections.append({ text: "and no semicolons", mode: "steer", at: 2 });
  const out: string[] = [];
  childStop({ ctx: f.ctx, input: stopPayload(), err: () => {}, out: (x) => out.push(x) });
  assert.equal(out.length, 1);
  assert.deepEqual(JSON.parse(out[0]!), {
    decision: "block",
    reason: "use tabs\n\nand no semicolons",
  });
  assert.equal(f.queues.injections.list().length, 0, "in flight, not queued");
  assert.equal(
    f.queues.injections.has(() => true),
    true,
    "kept until the next stop",
  );
  assert.equal(f.queues.settled.list().length, 0, "the turn did not end, so nothing settles");
});

test("a steer arriving as the child stops continues the turn, and the next stop settles", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  f.queues.injections.clear(); // hook rewake delivered the first request
  await f.store.append(f.mailbox, "steer", {
    ...f.base(),
    kind: "steer",
    requestId: f.requestId,
    text: "also add a test",
  });
  await child.runtime.poll(); // the steer is queued after the model finished but before Stop ran
  const out: string[] = [];
  childStop({ ctx: f.ctx, input: stopPayload(), err: () => {}, out: (x) => out.push(x) });
  assert.match(JSON.parse(out[0]!).reason, /also add a test/);
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  assert.equal(
    f.store.list(f.mailbox, ["result"]).length,
    0,
    "no result before the steer is acted on",
  );
  childStop({
    ctx: f.ctx,
    input: stopPayload({ last_assistant_message: "done with test", stop_hook_active: true }),
    err: () => {},
    out: (x) => out.push(x),
  });
  assert.equal(out.length, 1, "the second stop does not block");
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  const result = f.store.list(f.mailbox, ["result"])[0]!.record;
  assert.equal(result.kind === "result" && result.text, "done with test");
});

test("an interrupted child gets the continuation queued and its request stays open", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  f.queues.injections.clear(); // hook rewake delivered the first request
  await f.store.append(f.mailbox, "interrupt", {
    ...f.base(),
    kind: "interrupt",
    requestId: f.requestId,
    text: "do this instead",
  });
  await child.runtime.poll();
  await f.w.clock.advanceAsync(10_000);
  await child.runtime.whenIdle();
  const queued = f.queues.injections.list().map((entry) => entry.value.text);
  assert.equal(queued.length, 1);
  assert.match(queued[0]!, /^<pelegate from="owner" kind="interrupt">[\s\S]*do this instead/);
  assert.equal(f.store.list(f.mailbox, ["result"]).length, 0, "the continuation answers");
});

test("an interrupt that finds the child idle, waiting on its owner, is queued for the hook as owner text", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  f.queues.injections.clear(); // hook rewake delivered the first request
  assert.equal((await child.runtime.awaitOwner({ text: "which one?" })).ok, true);
  childStop({ ctx: f.ctx, input: stopPayload(), err: () => {}, out: () => {} });
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  await f.store.append(f.mailbox, "interrupt", {
    ...f.base(),
    kind: "interrupt",
    requestId: f.requestId,
    text: "do this instead",
  });
  await child.runtime.poll();
  await child.runtime.whenIdle();
  const queued = f.queues.injections.list().map((entry) => entry.value.text);
  assert.equal(queued.length, 1);
  assert.match(queued[0]!, /^<pelegate from="owner" kind="interrupt">/);
});

test("the stop and rewake hooks deliver a queued text once between them", async (t) => {
  const f = await fixture(t, { request: false });
  f.queues.injections.append({ text: "only once", mode: "steer", at: 1 });
  const printed: string[] = [];
  const stopOut: string[] = [];
  childStop({ ctx: f.ctx, input: stopPayload(), err: () => {}, out: (x) => stopOut.push(x) });
  assert.equal(stopOut.length, 1);
  // The rewake hook finds the queue empty (a stale listing would lose its claim): no second print.
  const done = childRewake({
    ctx: f.ctx,
    timeoutMs: 600,
    toolsWait: NO_TOOLS_WAIT,
    err: (x) => printed.push(x),
  });
  await f.w.clock.advanceAsync(700);
  assert.equal(await done, 0);
  assert.deepEqual(printed, [], "no second delivery and no ENOENT report");
});

test("a claimed entry cannot be claimed again until it is restored", async (t) => {
  const f = await fixture(t, { request: false });
  f.queues.injections.append({ text: "x", mode: "steer", at: 1 });
  const name = f.queues.injections.list()[0]!.name;
  const first = f.queues.injections.claim(name);
  assert.ok(first);
  assert.equal(f.queues.injections.claim(name), undefined, "the second reader loses");
  f.queues.injections.release(first, "restore");
  assert.ok(f.queues.injections.claim(name), "a restored entry can be claimed again");
});

test("hook stop keeps the queue and blocks nothing when stdout is closed (EPIPE)", async (t) => {
  const f = await fixture(t, { request: false });
  f.queues.injections.append({ text: "keep", mode: "steer", at: 1 });
  assert.throws(() =>
    childStop({
      ctx: f.ctx,
      input: stopPayload(),
      err: () => {},
      out: () => {
        throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      },
    }),
  );
  assert.equal(f.queues.injections.list().length, 1, "restored for the next reader");
});

test("after the Claude Code block cap hook stop settles and leaves the queue", async (t) => {
  const f = await fixture(t, { request: false });
  const out: string[] = [];
  const stop = (extra: Record<string, unknown>) => {
    f.queues.injections.append({ text: "more", mode: "steer", at: 1 });
    childStop({ ctx: f.ctx, input: stopPayload(extra), err: () => {}, out: (x) => out.push(x) });
  };
  stop({}); // a fresh stop blocks once
  for (let i = 1; i < STOP_BLOCK_LIMIT; i++) stop({ stop_hook_active: true });
  assert.equal(out.length, STOP_BLOCK_LIMIT, "blocked up to the limit");
  assert.equal(f.queues.settled.list().length, 0);
  stop({ stop_hook_active: true }); // one more would be overridden by Claude Code
  assert.equal(out.length, STOP_BLOCK_LIMIT, "no further block");
  assert.equal(f.queues.settled.list().length, 1, "the turn is recorded as finished");
  assert.equal(f.queues.injections.list().length, 1, "the text waits for the next wake");
});

test("hook stop prints nothing and settles when no injection is queued", async (t) => {
  const f = await fixture(t, { request: false });
  const out: string[] = [];
  childStop({ ctx: f.ctx, input: stopPayload(), err: () => {}, out: (x) => out.push(x) });
  assert.deepEqual(out, []);
  assert.equal(f.queues.settled.list().length, 1);
});

test("hook stop keeps the injection and records no settle when the decision cannot be written", async (t) => {
  const f = await fixture(t, { request: false });
  f.queues.injections.append({ text: "keep me", mode: "steer", at: 1 });
  assert.throws(
    () =>
      childStop({
        ctx: f.ctx,
        input: stopPayload(),
        err: () => {},
        out: () => {
          throw new Error("stdout closed");
        },
      }),
    /stdout closed/,
  );
  assert.equal(f.queues.injections.list().length, 1);
  assert.equal(f.queues.settled.list().length, 0);
});

test("hook stop with an empty final text yields a failed empty_result", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  f.queues.injections.clear(); // hook rewake delivered the first request
  childStop({ ctx: f.ctx, input: stopPayload({ last_assistant_message: "" }), err: () => {} });
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  const result = f.store.list(f.mailbox, ["result"])[0]!.record;
  assert.equal(result.kind === "result" && result.outcome, "failed");
  assert.equal(result.kind === "result" && result.error?.code, "empty_result");
});

test("hook stop without last_assistant_message is recorded as empty and says so", async (t) => {
  const f = await fixture(t);
  const lines: string[] = [];
  childStop({ ctx: f.ctx, input: parseHookInput("{}"), err: (l) => lines.push(l) });
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /no last_assistant_message.*Action:/);
  assert.equal(f.queues.settled.list()[0]!.value.finalText, "");
});

test("stop_hook_active is recorded and the turn still settles", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  f.queues.injections.clear(); // hook rewake delivered the first request
  childStop({ ctx: f.ctx, input: stopPayload({ stop_hook_active: true }), err: () => {} });
  assert.equal(f.queues.settled.list()[0]!.value.stopHookActive, true);
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  assert.equal(f.store.list(f.mailbox, ["result"]).length, 1);
});

test("a steer record reaches the injection queue as a steer", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  f.queues.injections.clear();
  await f.store.append(f.mailbox, "steer", {
    ...f.base(),
    kind: "steer",
    requestId: f.requestId,
    text: "use tabs",
  });
  await child.runtime.poll();
  const queued = f.queues.injections.list();
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.value.mode, "steer");
  assert.match(queued[0]!.value.text, /use tabs/);
});

test("a reply record reaches the queue as a prompt after await_owner", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  const awaitOwner = child.tools.find((tool) => tool.name === "await_owner")!;
  const asked = await awaitOwner.call({ question: "which db?" });
  assert.equal(asked.isError, false, asked.text);
  const ask = f.store.list(f.mailbox, ["ask"])[0]!.record;
  f.queues.injections.clear(); // hook rewake delivered the first request
  childStop({ ctx: f.ctx, input: stopPayload({ last_assistant_message: "asked" }), err: () => {} });
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  assert.equal(f.store.readState(f.mailbox)!.lifecycle, "awaiting-owner");
  f.queues.injections.clear();
  await f.store.append(f.mailbox, "reply", {
    ...f.base(),
    kind: "reply",
    requestId: f.requestId,
    askId: ask.id,
    text: "postgres",
  });
  await child.runtime.poll();
  const queued = f.queues.injections.list();
  assert.equal(queued.length, 1);
  assert.match(queued[0]!.value.text, /postgres/);
});

test("notify_owner writes an ownerMessage record", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  const notify = child.tools.find((tool) => tool.name === "notify_owner")!;
  const sent = await notify.call({ message: "halfway there" });
  assert.equal(sent.isError, false, sent.text);
  const messages = f.store.list(f.mailbox, ["ownerMessage"]).map((s) => s.record);
  assert.equal(messages.length, 1);
  const message = messages[0]!;
  assert.equal(message.kind === "ownerMessage" && message.text, "halfway there");
});

test("a Claude session id the owner did not reserve fails startup with the cause", async (t) => {
  const f = await fixture(t);
  const child = f.open({ sessionId: "33333333-3333-4333-8333-333333333333" });
  const startup = await child.started;
  assert.equal(startup?.status, "failed");
  assert.equal(f.queues.injections.list().length, 0, "nothing is injected into a refused child");
  assert.ok(f.w.logger.lines.some((l) => /did not start.*reserved pi session/.test(l.message)));
});

test("an environment that is not a child contract is refused with every missing name", async (t) => {
  const f = await fixture(t);
  assert.throws(
    () =>
      childStop({
        ctx: { ...f.ctx, env: { PELEGATE_CHILD: "1" } },
        input: stopPayload(),
        err: () => {},
      }),
    /PELEGATE_MAILBOX is not set/,
  );
});

test("a PELEGATE_MAILBOX outside the mailbox root is refused (data-root safety)", async (t) => {
  const f = await fixture(t);
  const outside = mkdtempSync(join(tmpdir(), "pelegate-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const bad = { ...f.ctx, env: { ...f.ctx.env, PELEGATE_MAILBOX: outside } };
  assert.throws(
    () => childStop({ ctx: bad, input: stopPayload(), err: () => {} }),
    /not a directory directly under .*Action:/,
  );
  // Negative control: the same call with the real mailbox succeeds.
  childStop({ ctx: f.ctx, input: stopPayload(), err: () => {} });
  assert.equal(f.queues.settled.list().length, 1);
});

test("a mailbox that is a symlink is refused", async (t) => {
  const f = await fixture(t);
  const target = mkdtempSync(join(tmpdir(), "pelegate-target-"));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  const link = join(f.mailboxRoot, "0".repeat(32));
  symlinkSync(target, link);
  const bad = { ...f.ctx, env: { ...f.ctx.env, PELEGATE_MAILBOX: link } };
  assert.throws(
    () => childStop({ ctx: bad, input: stopPayload(), err: () => {} }),
    /does not exist or is not a plain directory/,
  );
});

test("the real server loop lists the child tools before start() has finished", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  const server = createMcpServer({
    tools: child.tools,
    info: { name: "pelegate", version: TEST_VERSION },
    log: () => {},
    onToolsListed: () => child.markToolsListed(),
  });
  const frames = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ];
  const out: unknown[] = [];
  await serveLines(
    server,
    (async function* () {
      for (const frame of frames) yield JSON.stringify(frame);
    })(),
    (frame) => out.push(JSON.parse(frame)),
  );
  const list = out.find((r) => (r as { id: number }).id === 2) as {
    result: { tools: { name: string; inputSchema: { type: string } }[] };
  };
  assert.deepEqual(list.result.tools.map((x) => x.name).sort(), [
    "attach_handoff",
    "await_owner",
    "notify_owner",
    "whoami",
  ]);
  for (const tool of list.result.tools) assert.equal(tool.inputSchema.type, "object");
  assert.ok(existsSync(join(f.mailbox, "claude-tools-listed")), "the listing is recorded");
  await child.started;
});

const rewakeOf = (f: Awaited<ReturnType<typeof fixture>>, out: string[], timeoutMs = 60_000) =>
  childRewake({
    ctx: f.ctx,
    timeoutMs,
    err: (text) => out.push(text),
  });

test("hook rewake holds the first wake until the tools are listed, then delivers it", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  const out: string[] = [];
  const done = rewakeOf(f, out);
  await f.w.clock.advanceAsync(2000);
  assert.deepEqual(out, [], "nothing is printed before tools/list was answered");
  child.markToolsListed();
  await f.w.clock.advanceAsync(2000);
  assert.equal(await done, 2);
  assert.match(out[0]!, /do the thing/);
});

test("hook rewake wakes anyway when the tools are never listed, and a stale marker does not count", async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.mailbox, "claude-tools-listed"), "");
  const child = f.open(); // a new process clears an earlier process's marker
  await child.started;
  assert.ok(!existsSync(join(f.mailbox, "claude-tools-listed")));
  const out: string[] = [];
  const done = rewakeOf(f, out);
  await f.w.clock.advanceAsync(10_000);
  assert.deepEqual(out, [], "still held at 10 s");
  await f.w.clock.advanceAsync(12_000);
  assert.equal(await done, 2);
  assert.equal(out.length, 1);
});

test("SIGTERM and a stdout error close the child once and exit, with cause and action for the error", async () => {
  const { EventEmitter } = await import("node:events");
  const run = async (
    trigger: (
      signals: InstanceType<typeof EventEmitter>,
      out: InstanceType<typeof EventEmitter>,
    ) => void,
  ) => {
    const signals = new EventEmitter();
    const stdout = new EventEmitter();
    const log: string[] = [];
    const exits: number[] = [];
    let closes = 0;
    watchChildShutdown({
      signals,
      stdout,
      close: async () => void closes++,
      log: (text) => log.push(text),
      exit: (code) => exits.push(code),
    });
    trigger(signals, stdout);
    trigger(signals, stdout);
    await new Promise((resolve) => setImmediate(resolve));
    return { log, exits, closes };
  };
  const term = await run((signals) => signals.emit("SIGTERM"));
  assert.deepEqual([term.closes, term.exits, term.log], [1, [0], []]);
  const epipe = await run((_, out) => out.emit("error", new Error("write EPIPE")));
  assert.deepEqual([epipe.closes, epipe.exits], [1, [0]]);
  assert.match(epipe.log[0]!, /write EPIPE.*Action:/);
});

test("the next hook stop reports a failed removal and still records the settle", async (t) => {
  const f = await reporting(t);
  f.owner("do the thing");
  assert.deepEqual(f.stop(), ["do the thing"]);
  const errors: string[] = [];
  const real = fs.unlinkSync;
  fs.unlinkSync = (path) => {
    if (String(path).includes(".flight-")) throw new Error("disk full");
    real(path);
  };
  syncBuiltinESMExports();
  try {
    childStop({
      ctx: f.ctx,
      input: stopPayload({ stop_hook_active: true }),
      err: (text) => errors.push(text),
      out: () => assert.fail("nothing to print"),
    });
  } finally {
    fs.unlinkSync = real;
    syncBuiltinESMExports();
  }
  assert.match(errors.join(), /could not remove a delivered message .*disk full.*Action: /);
  assert.equal(f.queues.settled.list().length, 1);
});

test("hook rewake puts back the entries it already claimed when a later claim fails", async (t) => {
  const f = await fixture(t, { request: false });
  const source = f.queues.injections;
  source.append({ text: "first", mode: "steer", at: 1 });
  source.append({ text: "second", mode: "steer", at: 2 });
  let calls = 0;
  const failing = {
    list: () => source.list(),
    claim: (name: string) => {
      if (++calls === 2) throw new Error("EIO");
      return source.claim(name);
    },
    release: (entry: Parameters<typeof source.release>[0], outcome: "delivered" | "restore") =>
      source.release(entry, outcome),
    launch: () => assert.fail("nothing goes in flight after a failed claim"),
  };
  await assert.rejects(
    waitForInjection({
      source: failing,
      deliveryId: () => "abc",
      clock: f.w.clock,
      timeoutMs: 1000,
      pollMs: 10,
      print: () => assert.fail("nothing may be printed after a failed claim"),
      err: () => {},
    }),
    /EIO/,
  );
  assert.equal(source.list().length, 2, "the first entry is back in the queue, not stranded");
});

// -- the journal in a child (#254) ----------------------------------------------------------------

test("a child announces its writes in its own series", async (t) => {
  const f = await fixture(t);
  const child = f.open(
    {},
    {
      notices: (settings) =>
        createJournalNotifier({
          dataRoot: f.ctx.dataRoot,
          settings,
          clock: f.w.clock,
          host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
          runId: () => crypto.randomUUID(),
          pid: process.pid,
          version: TEST_VERSION,
          schedule: (fn) => fn(),
        }),
    },
  );
  await child.started;
  const series = readJournal(f.ctx.dataRoot);
  assert.equal(series.length, 1, "the child opened one series");
  const kinds = series[0]!.notices.map((n) => n.kind);
  assert.ok(kinds.includes("state"), `the child's state writes were announced: ${kinds.join()}`);
  await child.close();
});

test("the real `hook rewake` takes the watch over, whatever an older one holds", (t) => {
  const c = childProcess(t);
  c.queues.injections.append({ text: "please look", mode: "prompt", at: 0 });
  writeFileSync(join(c.mailbox, "claude-tools-listed"), "");
  c.queues.marks.armWatch("older");
  // The lock a top-level owner's watch holds does not refuse a child's.
  const key = createHash("sha256").update(c.mailbox).digest("hex");
  const release = claimProcessLock(join(c.dir, "locks", `hook-${key}`), { name: "rewake watch" });
  try {
    const newer = pelegate(t, ["hook", "rewake", "--timeout-ms", "2000"], {
      ...c,
      input: '{"session_id":"after-clear","source":"clear"}',
    });
    assert.equal(newer.status, 2, newer.stderr);
    assert.notEqual(c.queues.marks.watch(), "older");
  } finally {
    release();
  }
});

// -- reports of this child's own children (#76) ---------------------------------------------------

/** A child with an empty mailbox, its hooks with their output, and the wake it holds results by. */
async function reporting(t: TestContext) {
  const f = await fixture(t, { request: false });
  const report = (text: string, wake = true) =>
    f.queues.reports.append({
      text,
      wake,
      kind: "result",
      at: f.w.clock.now(),
    });
  const owner = (text: string) => f.queues.injections.append({ text, mode: "steer", at: 1 });
  /** What a text printed by `hook rewake` says below its delivery line. */
  const body = (text: string) =>
    text.replace(/^pelegate: delivered message [0-9a-f]{12} follows; this is not an error\.\n/, "");
  const rewake = async (print?: (text: string) => void, timeoutMs = 1000) => {
    const out: string[] = [];
    const done = childRewake({
      ctx: f.ctx,
      timeoutMs,
      toolsWait: NO_TOOLS_WAIT,
      err: print ?? ((text) => out.push(text)),
    });
    done.catch(() => {});
    await f.w.clock.advanceAsync(timeoutMs + 100);
    return { code: await done, out, bodies: out.map(body) };
  };
  const stop = (out?: (text: string) => void) => {
    const printed: string[] = [];
    childStop({
      ctx: f.ctx,
      input: stopPayload(),
      err: () => {},
      out: out ?? ((text) => printed.push((JSON.parse(text) as { reason: string }).reason)),
    });
    return printed;
  };
  const prompt = (text: string) =>
    childPrompt({ ctx: f.ctx, input: { prompt: text }, err: () => {} });
  const wake = openChildWake({
    queues: f.queues,
    dataRoot: f.ctx.dataRoot,
    mailbox: f.mailbox,
    clock: f.w.clock,
    logger: f.w.logger,
    alert: () => {},
  });
  /** A turn ends; returns when. */
  const settle = async () => {
    await f.w.clock.advanceAsync(10);
    assert.deepEqual(stop(), []);
    f.queues.marks.setWaiting(false); // the server resolved it
    return f.queues.settled.list().at(-1)!.value.at;
  };
  const left = () => [f.queues.injections, f.queues.reports].map((q) => q.list().length);
  const anywhere = () => [f.queues.injections, f.queues.reports].map((q) => q.has(() => true));
  return {
    ...f,
    report,
    owner,
    rewake,
    stop,
    prompt,
    wake,
    settle,
    left,
    anywhere,
  };
}

for (const hook of ["rewake", "stop"] as const) {
  const read = async (f: Awaited<ReturnType<typeof reporting>>, print?: (t: string) => void) =>
    hook === "stop" ? f.stop(print) : (await f.rewake(print)).bodies;

  test(`hook ${hook} prints the owner's texts first, then the reports, as one text`, async (t) => {
    const f = await reporting(t);
    f.report("report one");
    f.report("quiet two", false);
    f.owner("owner text");
    assert.deepEqual(await read(f), ["owner text\n\nreport one\n\nquiet two"]);
    assert.deepEqual(f.left(), [0, 0]);
    // Neither deletes: what is printed stays in flight.
    assert.deepEqual(f.anywhere(), [true, true]);
  });

  test(`hook ${hook} puts each entry back in its own queue when printing fails`, async (t) => {
    const f = await reporting(t);
    f.report("report");
    f.owner("owner text");
    await assert.rejects(
      async () =>
        read(f, () => {
          throw new Error("pipe closed");
        }),
      /pipe closed/,
    );
    assert.deepEqual(f.left(), [1, 1]);
  });
}

test("a quiet report alone neither wakes nor blocks a stop", async (t) => {
  const f = await reporting(t);
  f.report("quiet", false);
  const woken = await f.rewake();
  assert.deepEqual([woken.code, woken.out], [0, []]);
  assert.deepEqual(f.stop(), []);
  assert.equal(f.queues.settled.list().length, 1, "the turn is recorded");
  assert.deepEqual(f.left(), [0, 1]);
  // Not even claimed: the watch polls, and a rename each time would hide it from the other hook.
  blockStopOnInjections({
    ...BLOCK,
    source: f.queues.injections,
    reports: {
      list: () => f.queues.reports.list(),
      claim: () => assert.fail("claimed"),
      release: () => assert.fail("released"),
      launch: () => assert.fail("launched"),
    },
    out: () => assert.fail("nothing to print"),
    err: () => {},
  });
});

test("a quiet report stays when another reader holds everything that wakes", async (t) => {
  const f = await reporting(t);
  f.report("loud");
  f.report("quiet", false);
  const source = f.queues.reports;
  const printed: string[] = [];
  const blocked = blockStopOnInjections({
    ...BLOCK,
    source: f.queues.injections,
    reports: {
      list: () => source.list(),
      // The other hook wins the waking report between the listing and the claim.
      claim: (name) =>
        source.list().find((e) => e.name === name)?.value.wake ? undefined : source.claim(name),
      release: (entry, outcome) => source.release(entry, outcome),
      launch: (entry, id, since) => source.launch(entry, id, since),
    },
    out: (text) => printed.push(text),
    err: () => {},
  });
  assert.deepEqual([blocked, printed, source.list().length], [false, [], 2]);
});

test("a steer read just before stop holds that settle until its own turn ends", async (t) => {
  const f = await reporting(t);
  f.owner("steer");
  const { out } = await f.rewake();
  const early = await f.settle(); // the final message was being written
  assert.equal(f.wake.mustHold(early), true);
  await f.w.clock.advanceAsync(10);
  f.prompt(out[0]!);
  assert.equal(f.wake.mustHold(early), true, "its turn has started");
  assert.equal(f.wake.mustHold(await f.settle()), false);
});

test("a text printed by a hook that then dies is delivered again", async (t) => {
  const f = await reporting(t);
  await f.settle();
  f.report("lost");
  await f.rewake(); // prints, and nothing ever shows it to the conversation
  assert.deepEqual((await f.rewake()).bodies, [], "not while Claude Code may still take it in");
  await f.w.clock.advanceAsync(30_000);
  assert.deepEqual((await f.rewake()).bodies, ["lost"]);
});

test("the wait for an unseen text counts from the end of the turn it was printed in", async (t) => {
  const f = await reporting(t);
  f.owner("steer");
  await f.rewake();
  await f.w.clock.advanceAsync(60_000); // a long final message
  await f.settle();
  assert.deepEqual((await f.rewake()).bodies, []);
});

test("a text in flight during a long turn is not put back", async (t) => {
  const f = await reporting(t);
  f.owner("steer");
  await f.rewake();
  f.prompt("something a person typed");
  await f.w.clock.advanceAsync(120_000);
  assert.deepEqual((await f.rewake()).bodies, []);
  await f.settle();
  await f.w.clock.advanceAsync(30_000);
  assert.deepEqual((await f.rewake()).bodies, ["steer"], "negative control: the turn has ended");
});

test("a text seen between tool calls does not hold the next settle", async (t) => {
  const f = await reporting(t);
  f.report("seen");
  const { out } = await f.rewake();
  await f.w.clock.advanceAsync(10);
  // Claude Code wraps and escapes what it shows the hook; the id is plain.
  f.prompt(JSON.stringify(`<system-reminder>${out[0]}</system-reminder>`));
  assert.deepEqual(f.anywhere(), [false, false]);
  assert.equal(f.wake.mustHold(await f.settle()), false);
});

test("a prompt typed by a person marks the turn as running and acknowledges nothing", async (t) => {
  const f = await reporting(t);
  f.owner("steer");
  await f.rewake();
  await f.settle();
  await f.w.clock.advanceAsync(10);
  f.prompt("what are you doing?");
  assert.equal(f.wake.turnRunning(), true);
  assert.deepEqual(f.anywhere(), [true, false]);
});

test("hook prompt records the start before it deletes, and reports a failure without throwing", async (t) => {
  const f = await reporting(t);
  const errors: string[] = [];
  f.owner("steer");
  const { out } = await f.rewake();
  mkdirSync(join(f.mailbox, "claude-turn-started")); // the mark cannot be written
  childPrompt({
    ctx: f.ctx,
    input: { prompt: out[0]! },
    err: (text) => errors.push(text),
  });
  assert.deepEqual(f.anywhere(), [true, false], "still held");
  assert.match(errors[0]!, /could not record that the turn started.*Action: /);
});

test("a blocking stop records that the turn goes on", async (t) => {
  const f = await reporting(t);
  const ended = await f.settle();
  await f.w.clock.advanceAsync(10);
  f.report("report");
  assert.deepEqual(f.stop(), ["report"]);
  assert.equal(f.wake.turnRunning(), true);
  assert.equal(f.wake.mustHold(ended), true);
});

test("at the block limit hook stop records the settle and leaves the report", async (t) => {
  const f = await reporting(t);
  writeFileSync(join(f.mailbox, "claude-stop-blocks"), String(STOP_BLOCK_LIMIT));
  f.report("late");
  childStop({
    ctx: f.ctx,
    input: stopPayload({ stop_hook_active: true }),
    err: () => {},
    out: () => assert.fail("no further block"),
  });
  assert.equal(f.queues.settled.list().length, 1);
  assert.deepEqual((await f.rewake()).bodies, ["late"]);
});

for (const hook of ["rewake", "stop"] as const)
  test(`a report claimed by a hook that died is printed by the next hook ${hook}`, async (t) => {
    const f = await reporting(t);
    const claim = f.queues.reports.claim(f.report("orphaned"))!;
    const read = async () => (hook === "stop" ? f.stop() : (await f.rewake()).bodies);
    assert.deepEqual(await read(), [], "a live reader's claim is left alone");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    renameSync(claim.claimed, claim.claimed.replace(`-${process.pid}-`, `-${dead}-`));
    assert.deepEqual(await read(), ["orphaned"]);
  });

test("a timed-out watch wakes a child that waits for its agents, and is silent otherwise", async (t) => {
  const f = await reporting(t);
  const silent = await f.rewake();
  assert.deepEqual([silent.code, silent.out], [0, []]);
  f.queues.marks.setWaiting(true);
  const woken = await f.rewake();
  assert.equal(woken.code, 2);
  assert.equal(woken.out.length, 1);
  assert.match(woken.out[0]!, /has not been sent yet.*End your turn/);
});

test("an owner message queued after hook stop listed the queue holds that settle", async (t) => {
  const f = await reporting(t);
  const ended = await f.settle();
  assert.equal(f.wake.mustHold(ended), false, "negative control");
  f.owner("late steer");
  assert.equal(f.wake.mustHold(ended), true);
});

/** A `hook rewake` left running, with what it printed; the session id changes with `/clear`. */
function watching(
  f: Awaited<ReturnType<typeof reporting>>,
  timeoutMs: number,
  sessionId = SESSION,
) {
  const out: string[] = [];
  const done = childRewake({
    ctx: { ...f.ctx, sessionId },
    timeoutMs,
    toolsWait: NO_TOOLS_WAIT,
    err: (text) => out.push(text),
  });
  return { out, done };
}

test("a watch armed while another waits takes over, and the old one exits without output", async (t) => {
  const f = await reporting(t);
  const old = watching(f, 30_000);
  await f.w.clock.advanceAsync(500);
  const newer = watching(f, 30_000, "33333333-3333-4333-8333-333333333333");
  f.owner("steer");
  await f.w.clock.advanceAsync(500);
  assert.deepEqual([await old.done, old.out], [0, []]);
  assert.equal(await newer.done, 2);
  assert.match(newer.out.join(), /steer/);
});

test("a watch that times out between hook stop and the server's poll wakes the child", async (t) => {
  const f = await reporting(t);
  const printed = watching(f, 1000);
  assert.deepEqual(f.stop(), []);
  await f.w.clock.advanceAsync(1100);
  assert.equal(await printed.done, 2);
  assert.match(printed.out.join(), /still outstanding/);
  f.queues.marks.setWaiting(false);
  assert.equal((await f.rewake()).code, 0, "negative control: the settle was resolved");
});

test("an old watch at its timeout says nothing when a newer one exists", async (t) => {
  const f = await reporting(t);
  const old = watching(f, 1000);
  assert.deepEqual(f.stop(), []);
  const newer = watching(f, 3000);
  await f.w.clock.advanceAsync(1100);
  assert.deepEqual([await old.done, old.out], [0, []]);
  await f.w.clock.advanceAsync(2000);
  assert.equal(await newer.done, 2, "the newest still wakes the child");
});

test("two watches that overlap on one queued text print it once", async (t) => {
  const f = await reporting(t);
  f.owner("steer");
  const source = f.queues.injections;
  // Both listed the entry before either claimed it.
  const listed = source.list();
  const printed: string[] = [];
  const watch = () =>
    waitForInjection({
      source: {
        list: () => listed,
        claim: (name) => source.claim(name),
        release: (entry, outcome) => source.release(entry, outcome),
        launch: (entry, id, since) => source.launch(entry, id, since),
      },
      deliveryId: () => "abc",
      clock: f.w.clock,
      timeoutMs: 0,
      pollMs: 10,
      print: (text) => printed.push(text),
    });
  assert.deepEqual(await Promise.all([watch(), watch()]), ["delivered", "timeout"]);
  assert.equal(printed.length, 1);
});

/**
 * Runs `hook` and lets only its first `steps` file changes happen, as if it were killed there: every
 * later one fails, so no clean-up runs either. Returns whether it was cut short.
 */
async function killedAfter(steps: number, hook: () => unknown): Promise<boolean> {
  const names = ["renameSync", "unlinkSync", "rmSync", "writeFileSync"] as const;
  const patched = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  const real = names.map((name) => patched[name]!);
  let done = 0;
  let killed = false;
  for (const [i, name] of names.entries())
    patched[name] = (...args) => {
      if (done >= steps) {
        killed = true;
        throw new Error("killed");
      }
      done++;
      return real[i]!(...args);
    };
  syncBuiltinESMExports();
  try {
    await hook();
  } catch (error) {
    if (!killed) throw error;
  } finally {
    for (const [i, name] of names.entries()) patched[name] = real[i]!;
    syncBuiltinESMExports();
  }
  return killed;
}

for (const hook of ["stop", "rewake", "prompt"] as const)
  test(`a kill after any disk step of hook ${hook} loses no text and leaves it pending`, async (t) => {
    const texts = ["owner text", "report text"];
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    let steps = 0;
    for (; ; steps++) {
      const f = await reporting(t);
      f.owner(texts[0]!);
      f.report(texts[1]!);
      // What reached the conversation: a Stop block's stdout, or a watch that exited.
      const seen = new Set<string>();
      const see = (text = "") => texts.filter((x) => text.includes(x)).forEach((x) => seen.add(x));
      let delivered = "";
      let watched: string | undefined;
      let blocked: string[] = [];
      if (hook === "prompt") see((delivered = (await f.rewake()).out[0]!));
      const killed = await killedAfter(steps, async () => {
        if (hook === "stop") blocked = f.stop();
        else if (hook === "rewake") watched = (await f.rewake()).out[0];
        else f.prompt(delivered);
      });
      // Claude Code ignores what a killed hook printed, so only a finished one counts.
      if (!killed) see(watched);
      if (!killed) see(blocked.join());
      for (const queue of [f.queues.injections, f.queues.reports])
        for (const name of existsSync(queue.directory) ? readdirSync(queue.directory) : [])
          renameSync(
            join(queue.directory, name),
            join(queue.directory, name.replace(`-${process.pid}-`, `-${dead}-`)),
          );
      for (const text of texts.filter((x) => !seen.has(x)))
        assert.ok(
          [f.queues.injections, f.queues.reports].some((q) => q.has((v) => v.text === text)),
          `step ${steps}: ${text} is gone`,
        );
      assert.equal(
        f.wake.pendingSince() !== undefined,
        f.anywhere().includes(true),
        `step ${steps}`,
      );
      // The next turn ends, and whatever never arrived is delivered again.
      f.stop(see);
      f.stop(see);
      f.queues.marks.setWaiting(false);
      await f.w.clock.advanceAsync(30_000);
      const again = (await f.rewake()).out[0];
      see(again);
      if (again !== undefined) f.prompt(again);
      assert.deepEqual([...seen].sort(), texts, `step ${steps}`);
      assert.equal(f.wake.pendingSince(), undefined, `step ${steps}`);
      if (!killed) break;
    }
    assert.ok(steps > 1, "the hook has more than one step to die at");
  });

for (const [name, times, recorded] of [
  ["once during the read, records the turn's request", 1, true],
  ["at every read, says it cannot tell the turn's request", Infinity, false],
] as const)
  test(`hook stop, with the state replaced ${name}`, async (t) => {
    const f = await fixture(t);
    const path = join(f.mailbox, "state.json");
    f.store.writeState(f.mailbox, {
      ...f.store.readState(f.mailbox)!,
      activeRequestId: f.requestId,
    });
    const state = fs.readFileSync(path, "utf8");
    const open = fs.openSync;
    let opens = 0;
    t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
      if (args[0] === path && ++opens <= times) {
        writeFileSync(`${path}.next`, state);
        renameSync(`${path}.next`, path);
      }
      return open(...args);
    });
    syncBuiltinESMExports();
    const errors: string[] = [];
    try {
      childStop({ ctx: f.ctx, input: stopPayload(), err: (m) => errors.push(m) });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual(
      f.queues.settled.list().map((event) => event.value.requestId),
      [recorded ? f.requestId : undefined],
    );
    if (recorded) assert.deepEqual(errors, []);
    else assert.match(errors.join(), /which request this turn belongs to.*changed while.*Action:/);
  });
