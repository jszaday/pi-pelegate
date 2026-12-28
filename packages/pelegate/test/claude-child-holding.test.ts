// What the MCP server of a delegated Claude child does about a text that has not been taken in: it
// holds the result, tells the owner once, and corrects a turn mark left behind by a turn that ended
// without its Stop hook.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openClaudeQueues } from "../src/adapters/claude-queue.ts";
import { childPrompt, childRewake, childStop, type ChildContext } from "../src/cli/child-main.ts";
import { openChildMcp } from "../src/cli/child-mcp.ts";
import { parseHookInput } from "../src/cli/hook.ts";
import type { HcStatus } from "../src/ports/hc.ts";
import { agentLabels } from "../src/services/shared/hc-labels.ts";
import { serializeSettings } from "../src/settings/resolve.ts";
import {
  OWNER_SESSION_ID,
  SCOPE_ID,
  TEST_VERSION,
  serviceWorld,
} from "./support/service-harness.ts";

const RUN = "11111111-1111-4111-8111-111111111111";
const LABEL = "worker";
const SESSION = "22222222-2222-4222-8222-222222222222";

async function fixture(t: TestContext) {
  const w = serviceWorld();
  t.after(() => w.cleanup());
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
  assert.equal((await child.started)?.status, "ready", "setup: the server is ready");

  /** One run of `hook rewake`; returns what it printed. */
  const rewake = async () => {
    const printed: string[] = [];
    const done = childRewake({
      ctx,
      timeoutMs: 1,
      toolsWait: { maxMs: 0, settleMs: 0 },
      err: (text) => printed.push(text),
    });
    await w.clock.advanceAsync(10);
    await done;
    return printed.join("\n");
  };
  const prompt = (text: string) =>
    childPrompt({ ctx, input: { prompt: text }, err: (message) => assert.fail(message) });
  const stop = () =>
    childStop({
      ctx,
      input: parseHookInput(
        JSON.stringify({ session_id: SESSION, last_assistant_message: "all done" }),
      ),
      err: (message) => assert.fail(message),
    });
  const scans = async (count: number) => {
    for (let i = 0; i < count; i++) await w.clock.advanceAsync(w.settings.health.staleScanMs);
  };
  /** Scans enough for a pending text to be overdue. */
  const overdue = () =>
    scans(Math.ceil(w.settings.health.blockedAttentionMs / w.settings.health.staleScanMs) + 2);
  const told = () =>
    store
      .list(mailbox, ["ownerMessage"])
      .flatMap(({ record }) => (record.kind === "ownerMessage" ? [record.text] : []));
  const results = () => store.list(mailbox, ["result"]);
  const setState = (state: HcStatus["state"]) =>
    w.hc.setStatus(term.address, { state } as HcStatus);
  return { w, queues, rewake, prompt, stop, scans, overdue, told, results, setState };
}

test("the result of a turn is held while a printed text has not entered the conversation", async (t) => {
  const f = await fixture(t);
  const delivered = await f.rewake();
  f.stop();
  await f.scans(1);
  assert.equal(f.results().length, 0, "held");
  f.prompt(delivered);
  await f.w.clock.advanceAsync(1000);
  f.stop();
  await f.w.clock.advanceAsync(1000);
  assert.equal(f.results().length, 1, "sent once the text is in and its turn ended");
});

test("the owner is told once about a text no hook takes in", async (t) => {
  const f = await fixture(t);
  await f.overdue();
  await f.overdue();
  assert.deepEqual(f.told(), [
    "This agent has 1 message(s) it has not read, and it is not waking to read them. Nothing was stopped or dropped. Check it with inspect_agent; typing any prompt in its terminal lets it continue, or stop it and start a new one.",
  ]);
});

test("control: the owner is told nothing about a text that was taken in", async (t) => {
  const f = await fixture(t);
  f.prompt(await f.rewake());
  await f.w.clock.advanceAsync(1000);
  f.stop();
  await f.overdue();
  assert.deepEqual(f.told(), []);
});

test("a turn mark is ended once hc reports the session idle at two scans in a row", async (t) => {
  const f = await fixture(t);
  f.prompt(await f.rewake());
  f.setState("working");
  await f.scans(3);
  assert.equal(f.queues.marks.turnRunning(), true, "control: a working turn stays running");
  f.setState("idle");
  await f.scans(1);
  assert.equal(f.queues.marks.turnRunning(), true, "one reading is not enough");
  await f.scans(2);
  assert.equal(f.queues.marks.turnRunning(), false);
  assert.equal(f.results().length, 0, "no result is made up");
});
