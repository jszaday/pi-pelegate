import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  OWNER_SESSION_ID,
  SCOPE_ID,
  TEST_VERSION,
  serviceWorld,
} from "../../test/support/service-harness.ts";
import type { FreehandEvent, FreehandRunOutcome } from "../adapters/freehand-events.ts";
import type { FreehandLauncher, FreehandSpawn } from "../adapters/freehand-process.ts";
import { callDriver, openFreehandCalls } from "../adapters/freehand-calls.ts";
import { programStatusSequence } from "../adapters/freehand-status.ts";
import { KINDS } from "../kinds/registry.ts";
import type { Env } from "../ports/runtime.ts";
import { serializeSettings } from "../settings/resolve.ts";
import { agentLabels } from "../services/shared/hc-labels.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import {
  openFreehandChild,
  parseFreehandChildArgs,
  watchFreehandSignals,
} from "./freehand-main.ts";

const RUN = "11111111-1111-4111-8111-111111111111";
const LABEL = "worker";
const SESSION = "22222222-2222-4222-8222-222222222222";

async function fixture(t: TestContext) {
  const w = serviceWorld();
  const agentDir = mkdtempSync(join(tmpdir(), "pelegate-fh-child-"));
  const template = mkdtempSync(join(tmpdir(), "pelegate-fh-template-"));
  writeFileSync(join(template, "config.json"), '{"provider":"openai-chat"}');
  t.after(() => {
    w.cleanup();
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(template, { recursive: true, force: true });
  });
  const store = new FileMailboxStore({
    mailboxRoot: join(agentDir, "pelegate", "mailboxes"),
    peersRoot: join(agentDir, "pelegate", "peers"),
    locksDir: join(agentDir, "pelegate", "locks"),
    kinds: KINDS,
    settings: () => w.settings,
    clock: w.clock,
  });
  const mailbox = store.locate(SCOPE_ID, LABEL);
  const term = await w.hc.run({
    argv: ["pelegate", "freehand-child"],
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
  const request = { ...base(), kind: "request" as const, text: "run echo pong" };
  store.append(mailbox, "request", request);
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
    HC_TERMINAL_ID: term.address,
    PATH: "/usr/bin",
    FREEHAND_HOME: template,
  };
  // A scripted FreeHand: each launch waits for the test to finish it.
  const launches: {
    spawn: FreehandSpawn;
    interrupts: number;
    finish(outcome: Partial<FreehandRunOutcome>, events?: FreehandEvent[]): Promise<void>;
  }[] = [];
  const launcher: FreehandLauncher = (spawn) => {
    let resolve!: (o: FreehandRunOutcome) => void;
    const done = new Promise<FreehandRunOutcome>((r) => (resolve = r));
    const entry = {
      spawn,
      interrupts: 0,
      async finish(outcome: Partial<FreehandRunOutcome>, events: FreehandEvent[] = []) {
        for (const e of events) spawn.onEvent(e);
        resolve({
          code: 0,
          signal: null,
          stderrTail: "",
          malformedLines: 0,
          toolStarts: 0,
          ...outcome,
        });
        await new Promise((r) => setImmediate(r));
      },
    };
    launches.push(entry);
    return {
      pid: 1234,
      interrupt() {
        entry.interrupts++;
        return true;
      },
      done,
    };
  };
  const status: string[] = [];
  const open = (
    options: {
      policy?: { network: "deny" | "allow"; writes: "confine" | "allow" };
      policyHook?: {
        nodePath: string;
        nodeArgs: readonly string[];
        mainPath: string;
        tmpdirs: readonly string[];
      };
      startGuard?: Parameters<typeof openFreehandChild>[0]["startGuard"];
    } = {},
  ) => {
    const child = openFreehandChild({
      env,
      agentDir,
      dataRoot: join(agentDir, "pelegate"),
      cwd: "/work",
      clock: w.clock,
      ids: w.ids,
      logger: w.logger,
      pelegateVersion: TEST_VERSION,
      settings: w.settings,
      hc: w.hc,
      args: {
        freehand: "/opt/freehand",
        sessionId: SESSION,
        extraArgs: ["--model", "qwen3-8b"],
        policy: options.policy ?? { network: "allow", writes: "allow" },
      },
      ...(options.policyHook !== undefined ? { policyHook: options.policyHook } : {}),
      terminalId: term.address,
      launcher,
      writeStatus: (s) => status.push(s),
      realCwd: () => "/work",
      cliCommand: "'/usr/bin/node' '/opt/main.ts' child",
      ...(options.startGuard !== undefined ? { startGuard: options.startGuard } : {}),
    });
    t.after(() => child.close());
    return child;
  };
  return { w, store, mailbox, request, base, open, launches, status, agentDir, template };
}

const done = (summary: string): Extract<FreehandEvent, { type: "result" }> => ({
  type: "result",
  status: "done",
  summary,
  model: "qwen3-8b",
});

test("parseFreehandChildArgs accepts the launch's argv and names every problem otherwise", () => {
  const ok = parseFreehandChildArgs([
    "--freehand",
    "/opt/freehand",
    "--session-id",
    "s",
    "--model",
    "qwen3-8b",
    "--append-system-prompt",
    "Be brief.",
  ]);
  assert.deepEqual(ok, {
    ok: true,
    value: {
      freehand: "/opt/freehand",
      sessionId: "s",
      extraArgs: ["--model", "qwen3-8b"],
      instructions: "Be brief.",
      policy: { network: "deny", writes: "confine" },
    },
  });
  const opted = parseFreehandChildArgs([
    "--freehand",
    "/opt/freehand",
    "--session-id",
    "s",
    "--policy-network",
    "allow",
    "--policy-writes",
    "allow",
  ]);
  assert.deepEqual(opted.ok && opted.value.policy, { network: "allow", writes: "allow" });
  const wrong = parseFreehandChildArgs([
    "--freehand",
    "/f",
    "--session-id",
    "s",
    "--policy-writes",
    "maybe",
  ]);
  assert.equal(wrong.ok, false);
  if (!wrong.ok)
    assert.match(wrong.message, /--policy-writes must be confine or allow, got "maybe"/);
  const bad = parseFreehandChildArgs(["--freehand", "freehand", "--bogus"]);
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.match(bad.message, /absolute path/);
    assert.match(bad.message, /--session-id is missing/);
    assert.match(bad.message, /unknown argument "--bogus"/);
  }
});

test("a request reaches FreeHand and its reply returns as a completed result", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  assert.equal((await child.started)?.status, "ready");
  assert.equal(f.launches.length, 1, "the request started a FreeHand run");
  const run = f.launches[0]!;
  assert.match(run.spawn.stdin, /run echo pong/);
  assert.match(run.spawn.stdin, /delegated agent/, "the first prompt carries the preamble");
  assert.equal(run.spawn.command, "/opt/freehand");
  assert.deepEqual(run.spawn.args, ["--model", "qwen3-8b", "-p", "-", "--json"]);
  // FreeHand's environment: isolated home in the mailbox, config copied, no pelegate or hc variables.
  const home = run.spawn.env.FREEHAND_HOME!;
  assert.equal(home, join(f.mailbox, "freehand-home"));
  assert.equal(readFileSync(join(home, "config.json"), "utf8"), '{"provider":"openai-chat"}');
  // ... except the two names that locate the shell's call queue and carry the run id (negative control: nothing else)
  assert.deepEqual(
    Object.keys(run.spawn.env)
      .filter((k) => /^(PELEGATE_|HC_)/.test(k))
      .sort(),
    ["PELEGATE_CALLS_DIR", "PELEGATE_CALLS_RUN"],
  );
  assert.equal(run.spawn.env.PELEGATE_CALLS_DIR, join(f.mailbox, "freehand-calls"));
  assert.equal(run.spawn.env.PELEGATE_CALLS_RUN, RUN);
  assert.match(run.spawn.stdin, /'\/usr\/bin\/node' '\/opt\/main.ts' child ask/);
  assert.equal(run.spawn.env.PATH, "/usr/bin");
  await run.finish({ result: done("pong") }, [
    { type: "session", id: "fh-1", schema: 1 },
    done("pong"),
  ]);
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  const result = f.store.list(f.mailbox, ["result"])[0]!.record;
  assert.equal(result.kind === "result" && result.outcome, "completed");
  assert.equal(result.kind === "result" && result.text, "pong");
  assert.equal(f.store.readState(f.mailbox)!.lifecycle, "settled");
  assert.equal(f.store.readState(f.mailbox)!.model, "qwen3-8b");
  // the second `working` is the post-start refresh while the first request runs
  assert.deepEqual(f.status, [
    programStatusSequence("working"),
    programStatusSequence("working"),
    programStatusSequence("idle"),
  ]);
  assert.equal(programStatusSequence("working"), "\u001b]7501;state=working:app=freehand\u001b\\");
});

test("the guard is started in the mailbox and told each run's pid, with a token in FreeHand's environment (#92)", async (t) => {
  const f = await fixture(t);
  const calls: string[] = [];
  let logPath = "";
  const child = f.open({
    startGuard: (path) => {
      logPath = path;
      return {
        track: (pid, token) => calls.push(`track ${pid} ${token}`),
        untrack: (pid) => calls.push(`untrack ${pid}`),
      };
    },
  });
  await child.started;
  assert.equal(logPath, join(f.mailbox, "freehand-guard.log"));
  const run = f.launches[0]!;
  const token = run.spawn.env.PELEGATE_FREEHAND_RUN;
  assert.ok(token !== undefined && token !== "");
  assert.deepEqual(calls, [`track 1234 ${token}`]);
  await run.finish({ result: done("pong") }, [done("pong")]);
  await f.w.clock.advanceAsync(300);
  assert.deepEqual(calls, [`track 1234 ${token}`, "untrack 1234"]);
});

test("a failed FreeHand run becomes a failed result carrying the cause", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  await f.launches[0]!.finish({ code: 2, stderrTail: "no credentials" });
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  const result = f.store.list(f.mailbox, ["result"])[0]!.record;
  assert.equal(result.kind === "result" && result.outcome, "failed");
  assert.match(result.kind === "result" ? (result.error?.message ?? "") : "", /no credentials/);
});

test("an interrupt record aborts the run with one SIGINT, then its text continues the assignment", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  f.store.append(f.mailbox, "interrupt", {
    ...f.base(),
    kind: "interrupt",
    requestId: f.request.id,
    text: "do this instead",
  });
  child.runtime.poll();
  assert.equal(f.launches[0]!.interrupts, 1);
  await f.launches[0]!.finish({ code: 130 }, [{ type: "session", id: "fh-1", schema: 1 }]);
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  assert.equal(f.launches.length, 2, "the continuation is a new run");
  assert.deepEqual(f.launches[1]!.spawn.args.slice(0, 2), ["--resume", "fh-1"]);
  assert.match(f.launches[1]!.spawn.stdin, /do this instead/);
  assert.equal(f.store.list(f.mailbox, ["result"]).length, 0, "not over yet");
  await f.launches[1]!.finish({ result: done("redirected") }, [done("redirected")]);
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  const result = f.store.list(f.mailbox, ["result"])[0]!.record;
  assert.equal(result.kind === "result" && result.text, "redirected");
});

test("a steer mid-run is delivered on the next run and the result comes after it", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  f.store.append(f.mailbox, "steer", {
    ...f.base(),
    kind: "steer",
    requestId: f.request.id,
    text: "also print the date",
  });
  child.runtime.poll();
  assert.equal(f.launches.length, 1, "not injected into the running turn");
  await f.launches[0]!.finish({ result: done("first") }, [
    { type: "session", id: "fh-1", schema: 1 },
    done("first"),
  ]);
  assert.equal(f.launches.length, 2);
  assert.match(f.launches[1]!.spawn.stdin, /also print the date/);
  assert.equal(f.store.list(f.mailbox, ["result"]).length, 0);
  await f.launches[1]!.finish({ result: done("second") }, [done("second")]);
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  const result = f.store.list(f.mailbox, ["result"])[0]!.record;
  assert.equal(result.kind === "result" && result.text, "second");
});

test("closing the driver interrupts the running turn once and removes nothing it did not make", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  await child.close();
  assert.equal(f.launches[0]!.interrupts, 1);
  assert.ok(existsSync(f.mailbox));
});

test("SIGINT interrupts the turn without ending the driver; SIGTERM and SIGHUP close it once", async () => {
  const handlers = new Map<string, () => void>();
  const log: string[] = [];
  let interrupts = 0;
  let closes = 0;
  let exits: number[] = [];
  watchFreehandSignals({
    signals: { on: (event, listener) => void handlers.set(event, listener) },
    interrupt: () => void interrupts++,
    close: async () => void closes++,
    log: (text) => log.push(text),
    exit: (code) => void exits.push(code),
  });
  handlers.get("SIGINT")!();
  handlers.get("SIGINT")!();
  assert.equal(interrupts, 2);
  assert.equal(closes, 0);
  handlers.get("SIGHUP")!();
  handlers.get("SIGTERM")!();
  await new Promise((r) => setImmediate(r));
  assert.equal(closes, 1);
  assert.deepEqual(exits, [0]);
});

// ---- owner tools from the shell (#93) -------------------------------------------------------------

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** What the CLI does, minus the process: queue one call as the child's shell would and wait for the answer. */
async function shellCall(
  f: Fixture,
  tool: "notify_owner" | "await_owner" | "attach_handoff",
  args: Record<string, unknown>,
  runId = RUN,
) {
  let out: Awaited<ReturnType<typeof callDriver>> | undefined;
  let failure: Error | undefined;
  void callDriver({
    queues: openFreehandCalls(join(f.mailbox, "freehand-calls"), undefined),
    runId,
    tool,
    args,
    clock: f.w.clock,
    waitMs: 2000,
  }).then(
    (a) => (out = a),
    (e: Error) => (failure = e),
  );
  for (let i = 0; i < 40 && out === undefined && failure === undefined; i++)
    await f.w.clock.advanceAsync(100);
  if (failure) throw failure;
  assert.ok(out, "the driver answered");
  return out;
}

test("notify from the shell writes the same ownerMessage a pi child's notify_owner writes", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  const answer = await shellCall(f, "notify_owner", { message: "halfway there" });
  assert.equal(answer.isError, false, answer.text);
  assert.match(answer.text, /Notification queued for your owner/);
  const messages = f.store.list(f.mailbox, ["ownerMessage"]).map((s) => s.record);
  assert.equal(messages.length, 1);
  const message = messages[0]!;
  assert.equal(message.kind === "ownerMessage" && message.text, "halfway there");
  assert.equal(message.kind === "ownerMessage" && message.requestId, f.request.id);
  assert.equal(f.store.list(f.mailbox, ["result"]).length, 0, "the assignment goes on");
});

test("a notify with bad input relays the tool's own error", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  const answer = await shellCall(f, "notify_owner", { message: "x", surprise: 1 });
  assert.equal(answer.isError, true);
  assert.match(answer.text, /invalid/i);
  assert.equal(f.store.list(f.mailbox, ["ownerMessage"]).length, 0);
});

test("ask from the shell records the ask; the run ending does not finish the request; a reply starts the next run", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  const answer = await shellCall(f, "await_owner", { question: "which colour?" });
  assert.equal(answer.isError, false, answer.text);
  assert.match(answer.text, /Your turn ends here/);
  const ask = f.store.list(f.mailbox, ["ask"])[0]!.record;
  assert.equal(ask.kind === "ask" && ask.question, "which colour?");
  assert.equal(f.store.readState(f.mailbox)!.pendingAskId, ask.id);
  // A second question while one is open is the tool's error, relayed.
  const again = await shellCall(f, "await_owner", { question: "and size?" });
  assert.equal(again.isError, true);
  assert.match(again.text, /already waiting/);
  // The model ends its turn with a one-line reply: no result, the request stays open.
  await f.launches[0]!.finish({ result: done("Waiting for the owner's answer.") }, [
    { type: "session", id: "fh-1", schema: 1 },
    done("Waiting for the owner's answer."),
  ]);
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  assert.equal(f.store.list(f.mailbox, ["result"]).length, 0, "no result while the ask is open");
  assert.equal(f.store.readState(f.mailbox)!.lifecycle, "awaiting-owner");
  assert.equal(f.launches.length, 1);
  // The owner's reply starts the next --resume run, and its result finishes the assignment.
  f.store.append(f.mailbox, "reply", {
    ...f.base(),
    kind: "reply",
    requestId: f.request.id,
    askId: ask.id,
    text: "blue",
  });
  child.runtime.poll();
  assert.equal(f.launches.length, 2);
  assert.deepEqual(f.launches[1]!.spawn.args.slice(0, 2), ["--resume", "fh-1"]);
  assert.match(f.launches[1]!.spawn.stdin, /blue/);
  await f.launches[1]!.finish({ result: done("blue it is") }, [done("blue it is")]);
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  const result = f.store.list(f.mailbox, ["result"])[0]!.record;
  assert.equal(result.kind === "result" && result.text, "blue it is");
});

test("attach from the shell selects a result for the handoff; an unknown ref is the tool's error", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  const other = f.store.locate(SCOPE_ID, "scout");
  f.store.claim(other)();
  f.store.append(other, "result", {
    ...f.base(),
    label: "scout",
    kind: "result",
    requestId: "77777777-7777-4777-8777-777777777777",
    piSessionId: "x",
    outcome: "completed",
    text: "findings",
    completedAt: 1,
  });
  const bad = await shellCall(f, "attach_handoff", { refs: ["result:scout#9"] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /No stored result result:scout#9.*Action:|result:scout#9/s);
  const picked = await shellCall(f, "attach_handoff", { refs: ["result:scout#1"] });
  assert.equal(picked.isError, false, picked.text);
  assert.match(picked.text, /Selected 1 result reference/);
  await f.launches[0]!.finish({ result: done("ok") }, [done("ok")]);
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  const result = f.store.list(f.mailbox, ["result"])[0]!.record;
  assert.equal(result.kind === "result" && result.attachments?.[0]?.type, "result");
});

test("a call carrying another run's id is refused and writes no record", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  const answer = await shellCall(f, "notify_owner", { message: "spoof" }, "other-run");
  assert.equal(answer.isError, true);
  assert.match(answer.text, /not this agent's.*Action:/s);
  assert.equal(f.store.list(f.mailbox, ["ownerMessage"]).length, 0);
});

test("a call with the driver closed times out naming the cause and the action", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  await child.close();
  await assert.rejects(
    shellCall(f, "notify_owner", { message: "too late" }),
    /driver did not answer notify_owner.*Action:/s,
  );
  assert.equal(f.store.list(f.mailbox, ["ownerMessage"]).length, 0);
});

const HOOK = {
  nodePath: "/usr/bin/node",
  nodeArgs: ["--no-warnings"],
  mainPath: "/pelegate/main.ts",
  tmpdirs: ["/tmp"],
};

test("with the policy on, FreeHand's config gets the hook and the owner's own hooks stay", async (t) => {
  const f = await fixture(t);
  writeFileSync(
    join(f.template, "config.json"),
    '{"provider":"openai-chat","hooks":{"pre_bash":"/owner/check.sh","post_turn":["/owner/n.sh"]}}',
  );
  const child = f.open({ policy: { network: "deny", writes: "confine" }, policyHook: HOOK });
  assert.equal((await child.started)?.status, "ready");
  const home = f.launches[0]!.spawn.env.FREEHAND_HOME!;
  const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  assert.equal(config.provider, "openai-chat");
  assert.deepEqual(config.hooks.post_turn, ["/owner/n.sh"]);
  assert.equal(config.hooks.pre_bash.length, 2);
  assert.equal(config.hooks.pre_bash[1], "/owner/check.sh");
  const ours: string = config.hooks.pre_bash[0].command;
  assert.match(
    ours,
    /^'\/usr\/bin\/node' '--no-warnings' '\/pelegate\/main\.ts' 'freehand-policy' '--cwd' '\/work'/,
  );
  assert.match(ours, /'--allow' '\/tmp'/);
  assert.match(ours, /'--network' 'deny' '--writes' 'confine'/);
  assert.ok(ours.includes(join(home, "policy-refusals.jsonl")));
});

test("with the policy off no hook is installed and the config is copied as it is", async (t) => {
  const f = await fixture(t);
  const child = f.open();
  await child.started;
  const home = f.launches[0]!.spawn.env.FREEHAND_HOME!;
  assert.equal(readFileSync(join(home, "config.json"), "utf8"), '{"provider":"openai-chat"}');
});

test("the owner's result carries a note about the commands the policy refused", async (t) => {
  const f = await fixture(t);
  const child = f.open({ policy: { network: "deny", writes: "confine" }, policyHook: HOOK });
  await child.started;
  const home = f.launches[0]!.spawn.env.FREEHAND_HOME!;
  // what the hook process writes while FreeHand runs
  writeFileSync(
    join(home, "policy-refusals.jsonl"),
    `${JSON.stringify({ at: "t", rule: "writes", reason: "r", command: "echo x > /etc/pelegate-test" })}\n`,
  );
  await f.launches[0]!.finish({ result: done("could not write") }, [done("could not write")]);
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  const result = f.store.list(f.mailbox, ["result"])[0]!.record;
  const text = result.kind === "result" ? (result.text ?? "") : "";
  assert.match(text, /^could not write\n\n\[pelegate policy: 1 command was refused/);
  assert.match(text, /\[writes\] echo x > \/etc\/pelegate-test/);
});

test("a run without refusals leaves the result text alone", async (t) => {
  const f = await fixture(t);
  const child = f.open({ policy: { network: "deny", writes: "confine" }, policyHook: HOOK });
  await child.started;
  await f.launches[0]!.finish({ result: done("pong") }, [done("pong")]);
  await f.w.clock.advanceAsync(300);
  await child.runtime.whenIdle();
  const result = f.store.list(f.mailbox, ["result"])[0]!.record;
  assert.equal(result.kind === "result" && result.text, "pong");
});

test("a policy that is on but has no hook program refuses to start, naming the action", async (t) => {
  const f = await fixture(t);
  assert.throws(
    () => f.open({ policy: { network: "deny", writes: "confine" } }),
    /command policy is on.*Action:.*freehandPolicy: off/s,
  );
});

test("a template config that is not JSON cannot take the hook and says what to do", async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.template, "config.json"), "{ not json");
  assert.throws(
    () => f.open({ policy: { network: "deny", writes: "confine" }, policyHook: HOOK }),
    /cannot be read as JSON.*Action: fix the file/s,
  );
});
