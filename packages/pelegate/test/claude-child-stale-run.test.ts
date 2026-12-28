// A retry under the same label recreates the mailbox at the same path. A Claude child left from the
// earlier run must leave it alone: its MCP server and each of its hooks compare their run id
// (PELEGATE_RUN_ID) with the bootstrap record's before they read or change anything else there.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { openClaudeQueues } from "../src/adapters/claude-queue.ts";
import { childPrompt, childRewake, childStop, type ChildContext } from "../src/cli/child-main.ts";
import { openChildMcp } from "../src/cli/child-mcp.ts";
import { parseHookInput } from "../src/cli/hook.ts";
import { KINDS } from "../src/kinds/registry.ts";
import type { Env } from "../src/ports/runtime.ts";
import { agentLabels } from "../src/services/shared/hc-labels.ts";
import { serializeSettings } from "../src/settings/resolve.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { FakeClock } from "./support/fake-clock.ts";
import {
  OWNER_SESSION_ID,
  SCOPE_ID,
  TEST_VERSION,
  serviceWorld,
} from "./support/service-harness.ts";
import { waitFor } from "./support/wait.ts";

const OLD_RUN = "11111111-1111-4111-8111-111111111111";
const NEW_RUN = "33333333-3333-4333-8333-333333333333";
const LABEL = "worker";
const SESSION = "22222222-2222-4222-8222-222222222222";
const NO_TOOLS_WAIT = { maxMs: 0, settleMs: 0 };

/** The mailbox as the owner leaves it for run `runId`, with the contexts of both runs' processes. */
async function fixture(t: TestContext) {
  const w = serviceWorld();
  const agentDir = mkdtempSync(join(tmpdir(), "pelegate-stale-run-"));
  const dataRoot = join(agentDir, "pelegate");
  const mailboxRoot = join(dataRoot, "mailboxes");
  const store = new FileMailboxStore({
    mailboxRoot,
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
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
      runId: NEW_RUN,
      ownerSessionId: OWNER_SESSION_ID,
      scopeId: SCOPE_ID,
      label: LABEL,
    }),
    outlive_parent: true,
    no_notify: true,
  });
  const identity = {
    version: 1 as const,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
  };
  async function launch(runId: string) {
    const release = store.claim(mailbox);
    store.writeBootstrap(mailbox, {
      ...identity,
      runId,
      pelegateVersion: TEST_VERSION,
      depth: 1,
      definition: "scout",
      allowedDefinitions: [],
      childSessionId: SESSION,
      settings: serializeSettings(w.settings),
    });
    store.writeState(mailbox, {
      ...identity,
      runId,
      coreId: "core-1",
      piSessionId: SESSION,
      definition: "scout",
      cwd: "/work",
      depth: 1,
      lifecycle: "starting",
      updatedAt: w.clock.now(),
    });
    release();
    await store.append(mailbox, "request", {
      ...identity,
      runId,
      id: w.ids.uuid(),
      createdAt: w.clock.now(),
      kind: "request",
      text: "THE-NEW-REQUEST",
    });
  }
  const ctxOf = (runId: string): ChildContext => {
    const env: Env = {
      PELEGATE_CHILD: "1",
      PELEGATE_CHILD_TURN_HOOKS: "1",
      PELEGATE_WATCH_BACKSTOP_MS: "10000",
      PELEGATE_MAILBOX: mailbox,
      PELEGATE_RUN_ID: runId,
      PELEGATE_OWNER_SESSION_ID: OWNER_SESSION_ID,
      PELEGATE_SCOPE: SCOPE_ID,
      PELEGATE_LABEL: LABEL,
      PELEGATE_DEPTH: "1",
      PELEGATE_DEFINITION: "scout",
      PELEGATE_ALLOWED_DEFINITIONS: "",
    };
    return {
      env,
      agentDir,
      dataRoot,
      cwd: "/work",
      clock: w.clock,
      sessionId: SESSION,
      terminalId: term.address,
    };
  };
  const servers: ReturnType<typeof openChildMcp>[] = [];
  const open = (runId: string) => {
    const child = openChildMcp({
      ctx: ctxOf(runId),
      ids: w.ids,
      logger: w.logger,
      pelegateVersion: TEST_VERSION,
      settings: w.settings,
      hc: w.hc,
      realCwd: () => "/work",
    });
    servers.push(child);
    return child;
  };
  t.after(async () => {
    for (const server of servers) await server.close();
    w.cleanup();
    rmSync(agentDir, { recursive: true, force: true });
  });
  /** Every file of the mailbox with its bytes. */
  const files = () =>
    Object.fromEntries(
      readdirSync(mailbox, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .sort()
        .map((path) => [relative(mailbox, path), readFileSync(path, "base64")]),
    );
  /** Once a launch has created the mailbox. */
  const queues = () => openClaudeQueues(mailboxRoot, mailbox);
  /** A `hook rewake` of run `runId`. */
  async function rewake(runId: string) {
    let printed = "";
    const errors: string[] = [];
    const code = await childRewake({
      ctx: ctxOf(runId),
      timeoutMs: 0,
      toolsWait: NO_TOOLS_WAIT,
      err: (line) => errors.push(line),
      deliver: (text) => (printed += text),
    });
    return { code, printed, errors };
  }
  return { w, mailbox, queues, launch, ctxOf, open, files, rewake };
}

/** The mailbox after the retry: the new run's server has queued its request. */
async function retried(t: TestContext) {
  const f = await fixture(t);
  await f.launch(NEW_RUN);
  await f.open(NEW_RUN).started;
  assert.equal(f.queues().injections.list().length, 1, "setup: the request is queued");
  return f;
}

const stopInput = () =>
  parseHookInput(JSON.stringify({ session_id: SESSION, last_assistant_message: "OLD-ANSWER" }));

/** One line that states the cause and the action. */
function assertReason(lines: string[], prefix: string) {
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, new RegExp(`^${prefix}.*${OLD_RUN}.*${NEW_RUN}.* Action: [^\\n]+$`));
}

test("an old server that opens after the retry is refused and touches nothing", async (t) => {
  const f = await fixture(t);
  await f.launch(NEW_RUN);
  const before = f.files();
  assert.throws(
    () => f.open(OLD_RUN),
    (error: Error) => {
      assertReason([error.message], "this session is run ");
      return true;
    },
  );
  assert.deepEqual(f.files(), before);
  await f.open(NEW_RUN).started;
  assert.match((await f.rewake(NEW_RUN)).printed, /THE-NEW-REQUEST/);
});

test("an old `hook rewake` takes nothing and wakes nothing", async (t) => {
  const f = await retried(t);
  const before = f.files();
  const old = await f.rewake(OLD_RUN);
  assert.equal(old.code, 0);
  assert.equal(old.printed, "");
  assertReason(old.errors, "pelegate hook rewake: ");
  assert.deepEqual(f.files(), before);
  const own = await f.rewake(NEW_RUN);
  assert.equal(own.code, 2);
  assert.match(own.printed, /THE-NEW-REQUEST/);
  assert.deepEqual(own.errors, []);
});

test("an old `hook prompt` records nothing", async (t) => {
  const f = await retried(t);
  const before = f.files();
  const errors: string[] = [];
  childPrompt({
    ctx: f.ctxOf(OLD_RUN),
    input: { prompt: "typed in the old terminal" },
    err: (line) => errors.push(line),
  });
  assertReason(errors, "pelegate hook prompt: ");
  assert.deepEqual(f.files(), before);
  assert.match((await f.rewake(NEW_RUN)).printed, /THE-NEW-REQUEST/);
});

test("an old `hook stop` blocks nothing and records no turn", async (t) => {
  const f = await retried(t);
  const before = f.files();
  const errors: string[] = [];
  let out = "";
  childStop({
    ctx: f.ctxOf(OLD_RUN),
    input: stopInput(),
    err: (line) => errors.push(line),
    out: (text) => (out += text),
  });
  assert.equal(out, "");
  assertReason(errors, "pelegate hook stop: ");
  assert.deepEqual(f.files(), before);
  assert.match((await f.rewake(NEW_RUN)).printed, /THE-NEW-REQUEST/);
});

test("a watch that was waiting when the label was started again takes nothing", async (t) => {
  const f = await fixture(t);
  const clock = new FakeClock(1000);
  await f.launch(OLD_RUN);
  const errors: string[] = [];
  let printed = "";
  let code: number | undefined;
  void childRewake({
    ctx: { ...f.ctxOf(OLD_RUN), clock },
    timeoutMs: 60_000,
    toolsWait: NO_TOOLS_WAIT,
    err: (line) => errors.push(line),
    deliver: (text) => (printed += text),
  }).then((result) => (code = result));
  await clock.advanceAsync(300);
  await f.launch(NEW_RUN);
  f.queues().injections.append({ text: "FOR-THE-NEW-RUN", mode: "prompt", at: 1 });
  const before = f.files();
  await clock.advanceAsync(300);
  await waitFor(() => code !== undefined, { what: "the old watch to end" });
  assert.equal(code, 0);
  assert.equal(printed, "");
  assertReason(errors, "pelegate hook rewake: ");
  assert.deepEqual(f.files(), before);
});

test("hooks of the run the mailbox belongs to work as before", async (t) => {
  const f = await retried(t);
  const first = await f.rewake(NEW_RUN);
  assert.equal(first.code, 2);
  const errors: string[] = [];
  const err = (line: string) => errors.push(line);
  childPrompt({ ctx: f.ctxOf(NEW_RUN), input: { prompt: first.printed }, err });
  assert.equal(f.queues().injections.list().length, 0);
  childStop({ ctx: f.ctxOf(NEW_RUN), input: stopInput(), err });
  assert.equal(f.queues().settled.list().length, 1);
  assert.deepEqual(errors, []);
});

for (const [state, damage, warnings] of [
  ["missing", (file: string) => rmSync(file), 0],
  ["unreadable", (file: string) => writeFileSync(file, "{"), 1],
] as const) {
  test(`with a ${state} bootstrap record the hooks go on, so queued text is not stranded`, async (t) => {
    const f = await retried(t);
    damage(join(f.mailbox, "bootstrap.json"));
    const woken = await f.rewake(NEW_RUN);
    assert.equal(woken.code, 2);
    assert.match(woken.printed, /THE-NEW-REQUEST/);
    assert.equal(woken.errors.length, warnings);
    for (const line of woken.errors)
      assert.match(line, /^pelegate hook rewake: cannot tell which run .* Action: .* Cause: ".*"$/);
  });
}
