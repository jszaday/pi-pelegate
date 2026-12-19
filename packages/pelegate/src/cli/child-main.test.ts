import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { STOP_BLOCK_LIMIT, waitForInjection } from "./child-hook.ts";
import {
  childRewake,
  childStop,
  openChildMcp,
  watchChildShutdown,
  type ChildContext,
} from "./child-main.ts";
import { parseHookInput } from "./hook.ts";
import { createMcpServer, serveLines } from "./mcp.ts";

const RUN = "11111111-1111-4111-8111-111111111111";
const LABEL = "worker";
const SESSION = "22222222-2222-4222-8222-222222222222";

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

test("hook rewake in child mode prints the queued text, then removes it, and exits 2", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  const dir = f.queues.injections.directory;
  const seen: { text: string; held: number }[] = [];
  const code = await childRewake({
    ctx: f.ctx,
    timeoutMs: 5000,
    claimGuard: () => () => {},
    toolsWait: NO_TOOLS_WAIT,
    err: (text) =>
      seen.push({ text, held: readdirSync(dir).filter((n) => n.includes(".claimed-")).length }),
  });
  assert.equal(code, 2);
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.text, /do the thing/);
  assert.equal(seen[0]!.held, 1, "the entry is claimed, not yet deleted, at print time");
  assert.equal(readdirSync(dir).length, 0, "and is deleted after the print");
});

test("hook rewake in child mode exits 0 on timeout and prints nothing", async (t) => {
  const f = await fixture(t, { request: false });
  const out: string[] = [];
  const done = childRewake({
    ctx: f.ctx,
    timeoutMs: 1000,
    claimGuard: () => () => {},
    toolsWait: NO_TOOLS_WAIT,
    err: (text) => out.push(text),
  });
  await f.w.clock.advanceAsync(1100);
  assert.equal(await done, 0);
  assert.deepEqual(out, []);
});

test("hook rewake exits 0 without waiting when another watch holds the guard", async (t) => {
  const f = await fixture(t);
  assert.equal(
    await childRewake({ ctx: f.ctx, timeoutMs: 1000, claimGuard: () => undefined, err: () => {} }),
    0,
  );
});

test("hook rewake keeps the entry when printing fails", async (t) => {
  const f = await fixture(t, { request: false });
  f.queues.injections.append({ text: "keep me", mode: "steer", at: 1 });
  await assert.rejects(
    childRewake({
      ctx: f.ctx,
      timeoutMs: 1000,
      claimGuard: () => () => {},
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
  assert.equal(f.queues.injections.list().length, 0, "removed after the print");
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

test("an interrupted child finishes as interrupted and nothing is queued for its idle prompt", async (t) => {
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
  assert.equal(f.queues.injections.list().length, 0, "no hook can wake the idle prompt");
  const result = f.store.list(f.mailbox, ["result"])[0]!.record;
  assert.equal(result.kind === "result" && result.outcome, "interrupted", "the owner is told");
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
    claimGuard: () => () => {},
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
    claimGuard: () => () => {},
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

test("the rewake guard is keyed on the mailbox, not the session id", async (t) => {
  const f = await fixture(t, { request: false });
  const keys: string[] = [];
  await childRewake({
    ctx: { ...f.ctx, sessionId: "33333333-3333-4333-8333-333333333333" },
    timeoutMs: 1000,
    claimGuard: (key) => (keys.push(key), undefined),
    err: () => {},
  });
  assert.deepEqual(keys, [f.mailbox]);
});

test("hook rewake in child mode reports a failed removal through the warning sink, not the delivered text", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  const source = f.queues.injections;
  const failing = {
    list: () => source.list(),
    claim: (name: string) => source.claim(name),
    release: (entry: Parameters<typeof source.release>[0], outcome: "delivered" | "restore") => {
      if (outcome === "delivered") throw new Error("disk full");
      source.release(entry, outcome);
    },
  };
  const delivered: string[] = [];
  const warned: string[] = [];
  const outcome = await waitForInjection({
    source: failing,
    clock: f.w.clock,
    timeoutMs: 1000,
    pollMs: 10,
    print: (text) => delivered.push(text),
    err: (text) => warned.push(text),
  });
  assert.equal(outcome, "delivered");
  assert.equal(delivered.length, 1);
  assert.match(delivered[0]!, /do the thing/);
  assert.equal(warned.length, 1);
  assert.match(warned[0]!, /could not remove the delivered message .*disk full/);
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
  };
  await assert.rejects(
    waitForInjection({
      source: failing,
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

test("a child whose owner snapshot says journal announces its writes in its own series", async (t) => {
  const f = await fixture(t);
  const journalOwner = structuredClone(f.w.settings);
  journalOwner.journal.mode = "journal";
  f.store.writeBootstrap(f.mailbox, {
    ...f.store.readBootstrap(f.mailbox)!,
    settings: serializeSettings(journalOwner),
  });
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

test("a child whose owner snapshot says scan writes no journal file (children follow the owner's mode)", async (t) => {
  const f = await fixture(t);
  const scanOwner = structuredClone(f.w.settings);
  scanOwner.journal.mode = "scan";
  // the owner's snapshot reaches the child through the bootstrap record, as in delegation
  f.store.writeBootstrap(f.mailbox, {
    ...f.store.readBootstrap(f.mailbox)!,
    settings: serializeSettings(scanOwner),
  });
  let consulted = 0;
  const child = f.open(
    {},
    {
      notices: (settings) => {
        consulted++;
        return createJournalNotifier({
          dataRoot: f.ctx.dataRoot,
          settings,
          clock: f.w.clock,
          host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
          runId: () => crypto.randomUUID(),
          pid: process.pid,
          version: TEST_VERSION,
          schedule: (fn) => fn(),
        });
      },
    },
  );
  assert.equal(consulted, 1, "the notifier was wired, so only the mode keeps it quiet");
  const startup = await child.started;
  assert.equal(startup?.status, "ready");
  assert.equal(f.store.readState(f.mailbox)!.lifecycle, "accepted", "the child ran");
  assert.equal(existsSync(join(f.ctx.dataRoot, "journal")), false, "no journal directory");
  await child.close();
  assert.equal(existsSync(join(f.ctx.dataRoot, "journal")), false);
});
