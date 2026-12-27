// Failure scenarios of a delegated Claude Code child that has children of its own (#76). Drives only
// openChildMcp, childRewake, childStop and the mailbox files, so one file judges any wake design:
// PELEGATE_SCENARIO_WAKE=naive runs it against a deliberately wrong wake, which must fail.
//
// Claude Code is modelled as it was seen to behave: a text `hook rewake` prints enters the
// conversation at a tool boundary or at the start of the next turn, and only then does `hook prompt`
// (childPrompt) run, with the text wrapped. PELEGATE_SCENARIO_PROMPT=off leaves every such call
// out, which must fail too. `hook rewake` (childRewake) is armed, as the newest watch of
// the child, on every SessionStart, Stop and UserPromptSubmit; a test only says when what it printed is taken in.
//
// Metrics: a report's or owner's token is counted in what entered the conversation (entered rewake
// texts and stop block reasons); `early` counts results the child's owner received before the turn
// that may answer.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openChildWake, type OpenChildWake } from "../src/adapters/claude-owner-notifier.ts";
import { ClaudeChildSession } from "../src/adapters/claude-child-session.ts";
import { childPrompt, childRewake, childStop, type ChildContext } from "../src/cli/child-main.ts";
import { openChildMcp, type ChildMcp } from "../src/cli/child-mcp.ts";
import { parseHookInput } from "../src/cli/hook.ts";
import type { ChildOwner, OpenChildOwner } from "../src/cli/mcp-tools.ts";
import { childOwner } from "../src/cli/owner-main.ts";
import { FileQueue } from "../src/adapters/claude-queue.ts";
import { MessagingServiceImpl } from "../src/services/messaging.ts";
import { CoalescingNotifier } from "../src/services/owner-notices.ts";
import { ChildRuntime } from "../src/services/child-runtime.ts";
import { fail } from "../src/services/shared/outcome.ts";
import { child as childFiles, pelegate } from "./support/cli-process.ts";
import { KINDS } from "../src/kinds/registry.ts";
import type { Env, Notifier } from "../src/ports/runtime.ts";
import type { HcRunParams } from "../src/ports/hc.ts";
import { serializeSettings } from "../src/settings/resolve.ts";
import { agentLabels } from "../src/services/shared/hc-labels.ts";
import { createProcessJournal } from "../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import {
  OWNER_SESSION_ID,
  SCOPE_ID,
  TEST_VERSION,
  serviceWorld,
} from "./support/service-harness.ts";
import { WireServer } from "./support/rpc-server.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { shortRoot } from "./support/short-root.ts";

/** Appends every report to the injections queue, clears everything on takeOver and never holds. */
const naiveWake: OpenChildWake = ({ queues, clock }) => ({
  notifier: {
    deliver(notice, onDelivered) {
      queues.injections.append({ text: notice.content, mode: "prompt", at: clock.now() });
      onDelivered?.();
    },
    alert() {},
  },
  takeOver: () => queues.injections.clear(),
  mustHold: () => false,
  turnRunning: () => false,
  pendingSince: () => undefined,
  pendingCount: () => 0,
  noteWaiting() {},
  dispose() {},
});

const RUN = "11111111-1111-4111-8111-111111111111";
const LABEL = "worker";
const SESSION = "22222222-2222-4222-8222-222222222222";
const PI = "/opt/pi/bin/pi";
const NO_TOOLS_WAIT = { maxMs: 0, settleMs: 0 };
/** The clock step while waiting, and how many steps before the wait counts as never ending. */
const STEP_MS = 100;
const MAX_STEPS = 900;
/** How long an armed watch waits before it times out, unless a test says otherwise. */
const WATCH_MS = 60_000;
const promptHook = process.env.PELEGATE_SCENARIO_PROMPT !== "off";

/** A rewake text as `hook prompt` saw it in the live run: inside other text, partly escaped. */
const wrapped = (text: string) =>
  `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "pelegate": ${text.replaceAll("<", "&lt;")}\n</system-reminder>\n`;

interface Options {
  depth?: number;
  envDepth?: string;
  noBootstrap?: boolean;
  watchMs?: number;
  /** The version both sides run; a real server process needs the package's own. */
  version?: string;
  /** The definitions the child may delegate to (default: `generalist`). */
  allowed?: string[];
  /** PELEGATE_ALLOWED_DEFINITIONS, where it is to differ from the bootstrap. */
  envAllowed?: string;
  /** Replaces parts of the built owner side, to inject a failure or to observe a call. */
  wrapOwner?: (owner: ChildOwner) => ChildOwner;
  /** The settings snapshot in the bootstrap (default: the owner's settings). */
  snapshot?: unknown;
}

function wrapping(open: OpenChildOwner, wrap: Options["wrapOwner"]): OpenChildOwner {
  return (input) => {
    const built = open(input);
    return built.owner && wrap ? { ...built, owner: wrap(built.owner) } : built;
  };
}

async function harness(t: TestContext, openWake: OpenChildWake, options: Options = {}) {
  const w = serviceWorld();
  const agentDir = mkdtempSync(join(tmpdir(), "pelegate-scenario-"));
  const dataRoot = join(agentDir, "pelegate");
  const journal = () =>
    createProcessJournal({
      dataRoot,
      settings: () => w.settings,
      clock: w.clock,
      host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
      runId: () => randomUUID(),
      pid: process.pid,
      version: TEST_VERSION,
      schedule: (fn) => fn(),
    });
  const agents = journal(); // the series the other agents (this child's owner and children) write
  const store = new FileMailboxStore({
    mailboxRoot: join(dataRoot, "mailboxes"),
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
    scopeIndexPath: join(dataRoot, "mailbox-scope-index.json"),
    kinds: KINDS,
    settings: () => w.settings,
    clock: w.clock,
    logger: w.logger,
    notices: agents.notices,
  });
  const runs: HcRunParams[] = [];
  const realRun = w.hc.run.bind(w.hc);
  w.hc.run = async (params, signal) => {
    const terminal = await realRun(params, signal);
    if (params.env.PELEGATE_MAILBOX !== undefined) {
      runs.push(params);
      store.writeStartup(params.env.PELEGATE_MAILBOX, {
        version: 1,
        status: "ready",
        runId: params.env.PELEGATE_RUN_ID!,
        ownerSessionId: params.env.PELEGATE_OWNER_SESSION_ID!,
        scopeId: params.env.PELEGATE_SCOPE!,
        label: params.env.PELEGATE_LABEL!,
        at: w.clock.now(),
      });
    }
    return terminal;
  };
  const mailbox = store.locate(SCOPE_ID, LABEL);
  const term = await realRun({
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
  const depth = options.depth ?? 1;
  const pelegateVersion = options.version ?? TEST_VERSION;
  const identityFields = {
    version: 1 as const,
    runId: RUN,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
  };
  const release = store.claim(mailbox);
  if (!options.noBootstrap)
    store.writeBootstrap(mailbox, {
      ...identityFields,
      pelegateVersion,
      depth,
      definition: "scout",
      allowedDefinitions: options.allowed ?? ["generalist"],
      childSessionId: SESSION,
      settings: (options.snapshot ?? serializeSettings(w.settings)) as ReturnType<
        typeof serializeSettings
      >,
    });
  store.writeState(mailbox, {
    ...identityFields,
    coreId: "core-1",
    piSessionId: SESSION,
    definition: "scout",
    cwd: "/work",
    depth,
    lifecycle: "starting",
    updatedAt: w.clock.now(),
  });
  release();
  let n = 0;
  const envelope = () => ({
    ...identityFields,
    id: randomUUID(),
    createdAt: w.clock.now() + n++,
  });
  const requestId = randomUUID();
  await store.append(mailbox, "request", {
    ...envelope(),
    id: requestId,
    kind: "request",
    text: "do the thing",
  });
  const env: Env = {
    PELEGATE_CHILD: "1",
    PELEGATE_MAILBOX: mailbox,
    PELEGATE_RUN_ID: RUN,
    PELEGATE_OWNER_SESSION_ID: OWNER_SESSION_ID,
    PELEGATE_SCOPE: SCOPE_ID,
    PELEGATE_LABEL: LABEL,
    PELEGATE_DEPTH: options.envDepth ?? String(depth),
    PELEGATE_DEFINITION: "scout",
    PELEGATE_ALLOWED_DEFINITIONS: options.envAllowed ?? "generalist",
  };
  const ctx: ChildContext = {
    env,
    agentDir,
    dataRoot,
    cwd: "/work",
    clock: w.clock,
    sessionId: SESSION,
    terminalId: term.address,
  };

  interface Server {
    child: ChildMcp;
    /** Set for an abrupt death: what a killed process would no longer write is dropped. */
    dead: boolean;
    paused: boolean;
    /** Set to die between queueing a report and its processed mark. */
    noReceipt: boolean;
    /** Set to die between writing a result and clearing the waiting mark. */
    noClear: boolean;
    notifier?: Notifier;
    closeJournal(): void;
  }
  const servers: Server[] = [];
  const { wrapOwner } = options;
  let current: Server;
  async function start(options: { wait?: boolean } = {}) {
    const own = journal();
    const server = {
      dead: false,
      paused: false,
      noReceipt: false,
      noClear: false,
      closeJournal: () => own.close(),
    } as Server;
    server.child = openChildMcp({
      ctx,
      ids: w.ids,
      logger: w.logger,
      pelegateVersion,
      settings: w.settings,
      hc: w.hc,
      realCwd: () => "/work",
      owner: wrapping(
        childOwner({
          env: { PATH: "/usr/bin" },
          extensionPath: "/opt/pelegate/src/index.ts",
          claudeMainPath: "/opt/pelegate/src/cli/main.ts",
          bundledAgentsDir: join(import.meta.dirname, "..", "src", "definitions", "agents"),
          host: {
            resolveCommand: async (command) => (command === "pi" ? PI : undefined),
            pathKind: async (path) => (path === "/work" ? "directory" : "missing"),
          },
          agentDir,
          cwd: "/work",
          projectTrusted: false,
          hc: w.hc,
          journal: () => own,
        }),
        wrapOwner,
      ),
      openWake: (input) => {
        const wake = openWake(input);
        server.notifier = wake.notifier;
        return {
          ...wake,
          notifier: {
            deliver: (notice, ok, failed) => {
              if (server.dead) return;
              wake.notifier.deliver(notice, server.noReceipt ? () => {} : ok, failed);
              handed.push(notice.content);
            },
            alert: (text, level) => wake.notifier.alert(text, level),
          },
          takeOver: () => wake.takeOver(),
          mustHold: (at) => wake.mustHold(at),
          turnRunning: () => wake.turnRunning(),
          pendingSince: () => wake.pendingSince(),
          pendingCount: () => wake.pendingCount(),
          noteWaiting: (on) => {
            if (!server.dead && !server.noClear) wake.noteWaiting(on);
          },
          dispose: () => wake.dispose(),
        };
      },
    });
    const poll = server.child.session.poll.bind(server.child.session);
    server.child.session.poll = () => {
      if (!server.paused && !server.dead) poll();
    };
    servers.push(server);
    current = server;
    if (options.wait !== false) await server.child.started;
  }

  /** Advances the fake clock, letting file work run, until `done`. */
  async function until(done: () => boolean, what: string, steps = MAX_STEPS) {
    for (let i = 0; i < steps && !done(); i++) {
      await new Promise<void>((r) => setImmediate(r));
      await w.clock.advanceAsync(STEP_MS);
    }
    assert.ok(done(), `never happened: ${what}`);
  }
  const pass = async (ms: number) => {
    for (let i = 0; i < ms / STEP_MS; i++) {
      await new Promise<void>((r) => setImmediate(r));
      await w.clock.advanceAsync(STEP_MS);
    }
  };

  /** The notices that reached the wake, whenever it gives its receipt, and each report's token. */
  const handed: string[] = [];
  const tokens = new Map<string, string>();
  /** What entered the conversation, in order. */
  const entered: string[] = [];
  const reports: string[] = [];
  let early = 0;

  /** What Claude Code reports to hc about its own session. */
  const status = (state: "idle" | "working") => w.hc.setStatus(term.address, { state });
  /** The last `hook stop` blocked, so the next one is told the turn was continued. */
  let continued = false;
  /** Esc in the terminal, or an error: the turn is over, and no hook runs. */
  function esc() {
    continued = false;
    status("idle");
  }
  const watchMs = options.watchMs ?? WATCH_MS;
  /** What exited watches printed and has not reached the conversation. */
  const woken: string[] = [];
  let watching = 0;
  /** Kills the newest watch: its process runs no further. */
  let killWatch = () => {};
  /** A `hook rewake`, as each of those three events starts one; an older one then stops. */
  function arm() {
    let text = "";
    let killed = false;
    watching++;
    killWatch = () => {
      killed = true;
      watching--;
    };
    const sleep: typeof ctx.clock.sleep = async (ms, signal) => {
      await w.clock.sleep(ms, signal);
      if (killed) await new Promise(() => {});
    };
    void childRewake({
      ctx: { ...ctx, clock: { ...ctx.clock, now: () => w.clock.now(), sleep } },
      timeoutMs: watchMs,
      toolsWait: NO_TOOLS_WAIT,
      err: () => {},
      deliver: (x) => (text += x),
    }).then((code) => {
      watching--;
      if (code === 2) woken.push(text);
    });
  }
  /** UserPromptSubmit: a turn starts, or a text joins the running one. */
  function prompt(text: string) {
    status("working");
    if (promptHook)
      childPrompt({
        ctx,
        input: parseHookInput(JSON.stringify({ session_id: SESSION, prompt: text })),
        err: () => {},
      });
    arm();
  }
  /** A rewake text reaches the conversation. */
  async function enter(text: string) {
    await pass(STEP_MS);
    entered.push(text);
    prompt(wrapped(text));
  }

  /**
   * The next wake: what a watch printed, or code 0 once no watch is left waiting. The text enters
   * the conversation unless the caller says when (`enter: false`).
   */
  async function rewake(options: { enter?: boolean } = {}) {
    await until(
      () => woken.length > 0 || watching === 0,
      "a watch exits",
      watchMs / STEP_MS + MAX_STEPS,
    );
    const text = woken.shift();
    if (text === undefined) return { code: 0, text: "" };
    if (options.enter !== false) await enter(text);
    return { code: 2, text };
  }

  /** The Stop event: the block reason of `hook stop`, or undefined when the turn was recorded as ended. */
  function hookStop(finalText: string, active = continued): string | undefined {
    let out = "";
    childStop({
      ctx,
      input: parseHookInput(
        JSON.stringify({
          session_id: SESSION,
          last_assistant_message: finalText,
          stop_hook_active: active,
        }),
      ),
      err: () => {},
      out: (x) => (out += x),
    });
    arm();
    continued = out !== "";
    status(continued ? "working" : "idle");
    if (!continued) return undefined;
    const reason = (JSON.parse(out) as { reason: string }).reason;
    entered.push(reason);
    return reason;
  }
  /**
   * The Stop event when `hook stop` dies after it blocked and recorded the turn as started again:
   * its reason never reaches Claude Code, so the turn is over.
   */
  function killedStop(finalText: string) {
    const before = entered.length;
    assert.notEqual(hookStop(finalText), undefined, "it blocked");
    entered.length = before;
    esc();
  }
  /** Lets the runtime read the settle. */
  async function settle() {
    await pass(600);
    await current.child.runtime.whenIdle();
  }
  async function stop(finalText: string, active?: boolean) {
    await pass(STEP_MS); // a turn takes time: it cannot end in the same instant a report was read
    const reason = hookStop(finalText, active);
    await settle();
    return reason;
  }

  const results = () =>
    store
      .list(mailbox, ["result"])
      .map((s) => s.record)
      .flatMap((r) => (r.kind === "result" ? [r] : []));
  const messages = () =>
    store
      .list(mailbox, ["ownerMessage"])
      .map((s) => s.record)
      .flatMap((r) => (r.kind === "ownerMessage" ? [r] : []));
  /** Call where the child must not have answered yet. */
  const notYet = () => {
    if (results().length > 0) early++;
  };

  const tool = (name: string) => current.child.tools.find((x) => x.name === name);
  async function delegate(label: string) {
    const before = runs.length;
    let reply: { text: string; isError: boolean } | undefined;
    void tool("delegate_agent")!
      .call({ definition: "generalist", task: `look ${label}`, label })
      .then((r) => (reply = r));
    await until(() => reply !== undefined, `delegate_agent ${label}`);
    assert.equal(reply!.isError, false, reply!.text);
    assert.equal(runs.length, before + 1);
    const run = runs.at(-1)!;
    return { label, mailbox: run.env.PELEGATE_MAILBOX!, run };
  }
  type Kid = Awaited<ReturnType<typeof delegate>>;
  const kidEnvelope = (kid: Kid) => {
    const state = store.readState(kid.mailbox)!;
    return {
      version: 1 as const,
      id: randomUUID(),
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      scopeId: state.scopeId,
      label: kid.label,
      createdAt: w.clock.now(),
      requestId: state.activeRequestId ?? state.completedRequestId!,
    };
  };
  /** A child of this child answers; returns the record id. */
  async function report(kid: Kid, token: string) {
    reports.push(token);
    const record = {
      ...kidEnvelope(kid),
      kind: "result" as const,
      piSessionId: store.readState(kid.mailbox)!.piSessionId,
      outcome: "completed" as const,
      text: token,
      completedAt: w.clock.now(),
    };
    await store.append(kid.mailbox, "result", record);
    tokens.set(record.id, token);
    const { activeRequestId, ...state } = store.readState(kid.mailbox)!;
    store.writeState(kid.mailbox, {
      ...state,
      lifecycle: "settled",
      completedRequestId: activeRequestId!,
    });
    return record.id;
  }
  /** Until this child's side has taken the record: processed, or handed to a wake whose receipt comes later. */
  const taken = (kid: Kid, id: string) =>
    until(
      () =>
        store.isProcessed(kid.mailbox, "owner", id) ||
        (tokens.has(id)
          ? handed.some((text) => text.includes(tokens.get(id)!))
          : handed.length > 0),
      `notice of ${kid.label} taken`,
    );

  const count = (token: string) => entered.join("\n").split(token).length - 1;
  /** Queues an owner steer, whose text must arrive exactly once, like a report. */
  async function steer(token: string) {
    reports.push(token);
    await store.append(mailbox, "steer", {
      ...envelope(),
      kind: "steer",
      requestId,
      text: token,
    });
    await current.child.runtime.poll();
  }
  const metrics = () => ({
    lost: reports.filter((r) => count(r) === 0).length,
    repeated: reports.reduce((sum, r) => sum + Math.max(0, count(r) - 1), 0),
    early,
  });
  t.after(async () => {
    t.diagnostic(`metrics ${JSON.stringify(metrics())}`);
    for (const server of servers) {
      server.paused = true;
      await server.child.close();
      server.closeJournal();
    }
    agents.close();
    w.cleanup();
    rmSync(agentDir, { recursive: true, force: true });
  });

  /** The server is up and its first turn, the owner's request, is running. */
  async function begin() {
    await start();
    arm(); // SessionStart
    const first = await rewake();
    assert.equal(first.code, 2);
    assert.match(first.text, /do the thing/);
  }
  return {
    w,
    ctx,
    store,
    mailbox,
    requestId,
    runs,
    envelope,
    kidEnvelope,
    server: () => current,
    tool,
    start,
    begin,
    until,
    pass,
    rewake,
    killWatch: () => killWatch(),
    killedStop,
    esc,
    status,
    hookStop,
    stop,
    settle,
    delegate,
    report,
    taken,
    results,
    messages,
    notYet,
    count,
    metrics,
    entered,
    enter,
    prompt,
    steer,
    /** The child answered exactly once, with this text, and no report was lost or repeated. */
    verdict(finalText: string) {
      assert.deepEqual(metrics(), { lost: 0, repeated: 0, early: 0 });
      assert.deepEqual(
        results().map((r) => r.text),
        [finalText],
      );
    },
  };
}

function serviceMaxDepth(): number {
  const limit = serviceWorld();
  limit.cleanup();
  return limit.settings.delegation.maxAgentDepth;
}

/** The queue refuses the text holding `marker`, as a full disk would. */
function cannotQueue(t: TestContext, marker: string): void {
  const send = ClaudeChildSession.prototype.sendUserMessage;
  t.mock.method(
    ClaudeChildSession.prototype,
    "sendUserMessage",
    function (this: ClaudeChildSession, ...args: Parameters<typeof send>) {
      if (args[0].includes(marker)) throw new Error("disk full");
      send.apply(this, args);
    },
  );
}

function scenarios(wake: OpenChildWake): void {
  /** Ready for most scenarios: one child of this child works, and this child's turn has ended. */
  async function held(t: TestContext) {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.stop("waiting on kid-a");
    h.notYet();
    return { h, a };
  }

  test("F1 a report while the child is idle wakes it, and only that turn answers", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2);
    h.notYet();
    await h.stop("final");
    h.verdict("final");
  });

  test("F2 a report read while the final message is written is acted on before the child answers", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.taken(a, await h.report(a, "REPORT-A"));
    const read = await h.rewake({ enter: false });
    await h.stop("written without the report");
    h.notYet();
    await h.enter(read.text); // it starts a later turn
    await h.stop("final");
    h.verdict("final");
  });

  test("F2b an owner steer during a turn is delivered at once, and the turn answers", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.steer("STEER-NOW");
    assert.equal((await h.rewake()).code, 2);
    assert.equal(h.count("STEER-NOW"), 1);
    await h.stop("steered, waiting on kid-a");
    h.notYet();
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
  });

  test("F3a a report queued with no watch left waiting blocks the stop", async (t) => {
    const h = await harness(t, wake, { watchMs: 3000 });
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.pass(5000); // the watch armed during the turn has timed out
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.ok(await h.stop("old"), "blocked");
    h.notYet();
    await h.stop("final", true);
    h.verdict("final");
  });

  test("F3b a report between the recorded stop and the runtime's poll holds the result", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    h.server().paused = true;
    assert.equal(h.hookStop("old"), undefined);
    await h.taken(a, await h.report(a, "REPORT-A"));
    const early = await h.rewake({ enter: false }); // the Stop's watch takes it before the poll
    h.server().paused = false;
    await h.settle();
    h.notYet();
    await h.enter(early.text);
    await h.stop("final");
    h.verdict("final");
  });

  test("F3d a report after the runtime polled the stop", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2);
    h.notYet();
    await h.stop("final");
    h.verdict("final");
  });

  test("F4 a server restart before the report is queued", async (t) => {
    const { h, a } = await held(t);
    await h.server().child.close();
    const id = await h.report(a, "REPORT-A"); // no server: only the record in the mailbox
    await h.start();
    await h.taken(a, id);
    h.notYet();
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
  });

  test("F5 a server restart with the report queued and unread", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.server().child.close();
    await h.start();
    await h.settle();
    h.notYet();
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
  });

  test("F5b the hook reads the report while no server runs, then a server starts", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.server().child.close();
    assert.equal((await h.rewake()).code, 2);
    await h.start();
    await h.settle();
    h.notYet();
    await h.stop("final");
    h.verdict("final");
  });

  test("F5c a restart with an owner steer queued as well as the report", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.steer("STEER-KEPT");
    await h.server().child.close();
    await h.start();
    await h.pass(2000);
    await h.rewake();
    await h.stop("final");
    t.diagnostic(`steer printed ${h.count("STEER-KEPT")} time(s)`);
    assert.equal(h.count("STEER-KEPT"), 1, "the steer is delivered once");
    h.verdict("final");
  });

  /** The owner's interrupt_agent as the child sees it: hc's Esc (unless it missed), then the record. */
  async function interrupt(h: Awaited<ReturnType<typeof harness>>, landed = true) {
    if (landed) h.esc();
    await h.pass(100); // the continuation turn starts after the interrupted one was recorded as ended
    await h.store.append(h.mailbox, "interrupt", {
      ...h.envelope(),
      kind: "interrupt",
      requestId: h.requestId,
      text: "do this instead",
    });
    await h.server().child.runtime.poll();
    await h.server().child.runtime.whenIdle();
  }

  test("F6 an interrupt during a turn: the continuation reaches the child and one result answers it", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await interrupt(h);
    const woken = await h.rewake();
    assert.equal(woken.code, 2);
    assert.match(woken.text, /do this instead/);
    h.notYet();
    assert.notEqual(h.store.readState(a.mailbox)!.activeRequestId, undefined, "kid-a is kept");
    await h.stop("changed course");
    h.notYet();
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
    assert.equal(h.results()[0]!.outcome, "completed");
  });

  test("F6c an interrupt with no hook waiting: the owner is told, and a typed prompt delivers it", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    h.killWatch();
    // The end of the interrupted turn is recorded at the interrupt, not learnt from hc.
    t.mock.method(h.w.hc, "get", () => Promise.reject(new Error("hc is away")));
    await interrupt(h);
    await h.pass(h.w.settings.health.blockedAttentionMs);
    await h.until(() => h.messages().length > 0, "the owner is told");
    assert.match(h.messages()[0]!.text, /message\(s\) it has not read/);
    assert.equal(h.results().length, 0, "the request stays open");
    h.prompt("go on");
    assert.match((await h.rewake()).text, /do this instead/);
    await h.stop("final");
    h.verdict("final");
  });

  test("F6d an interrupt during a turn that a report started", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake();
    await interrupt(h);
    assert.match((await h.rewake()).text, /do this instead/);
    h.notYet();
    await h.stop("final");
    h.verdict("final");
  });

  test("F6e an interrupt that did not land: the turn takes the text in and ends normally", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await interrupt(h, false);
    assert.match((await h.rewake()).text, /do this instead/);
    await h.stop("final");
    h.verdict("final");
  });

  test("F6f an interrupt that did not land, as the turn ends: the stop is blocked with the text", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await interrupt(h, false);
    assert.match(h.hookStop("old answer") ?? "", /do this instead/);
    await h.settle();
    h.notYet();
    await h.stop("final", true);
    h.verdict("final");
  });

  test("F6g a continuation that cannot be queued ends as interrupted and names the agents still working", async (t) => {
    cannotQueue(t, "do this instead");
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await interrupt(h);
    await h.until(() => h.results().length > 0, "the interrupted result");
    const result = h.results()[0]!;
    assert.equal(result.outcome, "interrupted");
    assert.deepEqual(result.runningAgents, ["kid-a"]);
    assert.equal(result.runningTasks, undefined, "they are agents, not background tasks");
    assert.equal(h.store.readState(a.mailbox)!.activeRequestId !== undefined, true);
    const listed = await h.w.hc.list({ labels: { "pelegate.label": "kid-a" } });
    assert.equal(listed.terminals.length, 1, "the child of this child is still live");
  });

  test("F6b an interrupt while the result is held continues the child", async (t) => {
    const { h, a } = await held(t);
    await h.store.append(h.mailbox, "interrupt", {
      ...h.envelope(),
      kind: "interrupt",
      requestId: h.requestId,
      text: "DO-INSTEAD",
    });
    await h.server().child.runtime.poll();
    const read = await h.rewake();
    assert.match(read.text, /DO-INSTEAD/);
    await h.stop("changed course");
    h.notYet();
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
  });

  /** A turn that a steer is about to keep going: its Stop block holds the text. */
  async function blockedOnSteer(t: TestContext) {
    const h = await harness(t, wake);
    await h.begin();
    await h.pass(1000);
    await h.steer("STEER-S");
    assert.match(h.hookStop("first answer") ?? "", /STEER-S/);
    return h;
  }

  /** The same with a child's report in the block. */
  async function blockedOnReport(t: TestContext) {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.match(h.hookStop("first answer") ?? "", /REPORT-A/);
    return h;
  }

  for (const [queue, blocked, text] of [
    ["a steer", blockedOnSteer, "STEER-S"],
    ["a report", blockedOnReport, "REPORT-A"],
  ] as const) {
    test(`F6e ${queue} printed by a Stop block is not delivered again after an interrupt`, async (t) => {
      const h = await blocked(t);
      await interrupt(h);
      const woken = await h.rewake();
      assert.match(woken.text, /do this instead/);
      h.notYet();
      await h.stop("final");
      h.verdict("final");
      await h.pass(60_000);
      await h.rewake();
      assert.equal(h.count(text), 1);
    });

    test(`F6f ${queue} in a block not recorded as printed is delivered again after an interrupt`, async (t) => {
      const h = await blocked(t);
      // A hook killed before its print returned leaves no printed mark.
      rmSync(join(h.mailbox, "claude-stop-printed"));
      await interrupt(h);
      const woken = await h.rewake();
      assert.match(woken.text, /do this instead/);
      assert.match(woken.text, new RegExp(text));
    });
  }

  test("F6g an interrupt that did not land, before the block: the block's text is confirmed once", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await interrupt(h, false);
    assert.match(h.hookStop("old answer") ?? "", /do this instead/);
    await h.stop("final");
    h.verdict("final");
    await h.pass(60_000);
    await h.rewake();
    assert.equal(h.count("do this instead"), 1);
  });

  test("F6h the end of an interrupted turn cannot be written and hc is away: the owner is still told", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    h.killWatch();
    t.mock.method(h.w.hc, "get", () => Promise.reject(new Error("hc is away")));
    const end = join(h.mailbox, "claude-turn-ended");
    rmSync(end, { force: true });
    mkdirSync(end);
    await interrupt(h);
    rmSync(end, { recursive: true });
    await h.pass(h.w.settings.health.blockedAttentionMs * 2);
    assert.match(h.messages().at(-1)?.text ?? "", /not read/);
  });

  test("F7 children that finish after the turn ended yield one result, from the last turn", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    const b = await h.delegate("kid-b");
    await h.stop("dispatched");
    h.notYet();
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2);
    await h.stop("got A");
    h.notYet();
    await h.taken(b, await h.report(b, "REPORT-B"));
    assert.equal((await h.rewake()).code, 2);
    await h.stop("got both");
    h.verdict("got both");
  });

  test("F8 more stop blocks than Claude Code allows, a report at each: nothing lost", async (t) => {
    const h = await harness(t, wake, { watchMs: 3000 });
    await h.begin();
    const kids = [];
    for (let i = 0; i <= STOP_BLOCK_LIMIT; i++) kids.push(await h.delegate(`kid-${i}`));
    for (const [i, kid] of kids.entries()) {
      await h.pass(5000); // no watch is left, so the stop itself has to find the report
      await h.taken(kid, await h.report(kid, `REPORT-${i}-END`));
      await h.stop(`turn ${i}`, i > 0);
      h.notYet();
    }
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
  });

  test("F9 a message from a child after this child's result was sent", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
    const late = {
      ...h.kidEnvelope(a),
      kind: "ownerMessage" as const,
      piSessionId: h.store.readState(a.mailbox)!.piSessionId,
      text: "LATE-WORD",
    };
    await h.store.append(a.mailbox, "ownerMessage", late);
    await h.taken(a, late.id);
    assert.equal((await h.rewake()).code, 2);
    assert.equal(h.count("LATE-WORD"), 1);
    await h.stop("about the late word");
    assert.equal(h.results().length, 1, "no second result");
    assert.ok(
      h.messages().some((m) => m.text.includes("about the late word")),
      "the owner gets the late turn as a message",
    );
  });

  test("F10 a graceful exit while children run sends no result and leaves them running", async (t) => {
    const { h, a } = await held(t);
    await h.server().child.close();
    h.notYet();
    assert.ok(h.store.readState(a.mailbox)!.activeRequestId, "the child's request is still open");
    await h.start();
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
  });

  // Simulated kill: close() releases the claim as the dead-holder takeover would, while every notice
  // and marker write of the dead server is dropped. Not covered: a write cut half way, the stale-lock
  // takeover itself and a real signal.
  test("F10 an abrupt death loses nothing that was still unflushed", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    const b = await h.delegate("kid-b");
    await h.stop("waiting");
    const dying = h.server();
    dying.dead = true;
    const idA = await h.report(a, "REPORT-A");
    await h.pass(2000);
    assert.equal(h.store.isProcessed(a.mailbox, "owner", idA), false, "not taken by the dead one");
    await dying.child.close();
    h.notYet();
    await h.start();
    await h.taken(a, idA);
    await h.rewake();
    await h.stop("got A");
    h.notYet();
    await h.taken(b, await h.report(b, "REPORT-B"));
    await h.rewake();
    await h.stop("final");
    h.verdict("final");
  });

  test("F11 the bootstrap, not the environment, decides the owner tools", async (t) => {
    const limit = serviceWorld();
    const max = limit.settings.delegation.maxAgentDepth;
    limit.cleanup();
    const cases: [string, Options, boolean][] = [
      ["below the limit", { depth: max - 1 }, true],
      ["at the limit", { depth: max }, false],
      ["at the limit, environment lower", { depth: max, envDepth: "1" }, false],
      ["below the limit, environment higher", { depth: 1, envDepth: String(max) }, true],
      ["no bootstrap record", { noBootstrap: true }, false],
    ];
    for (const [name, options, served] of cases) {
      const h = await harness(t, wake, options);
      await h.start();
      assert.equal(h.tool("delegate_agent") !== undefined, served, name);
      assert.ok(h.tool("notify_owner"), name);
      assert.equal(h.tool("list_peers"), undefined, name);
    }
  });

  test("F12 delegate_agent refuses a definition that is not allowed", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    let reply: { text: string; isError: boolean } | undefined;
    void h
      .tool("delegate_agent")!
      .call({ definition: "scout", task: "look", label: "no" })
      .then((r) => (reply = r));
    await h.until(() => reply !== undefined, "the refusal");
    assert.equal(reply!.isError, true);
    assert.match(reply!.text, /may only delegate to: generalist/);
    assert.equal(h.runs.length, 0);
  });

  test("F13 a non-waking notice alone does not wake, block or hold; a waking one carries it", async (t) => {
    const { h, a } = await held(t);
    // No record kind sent by a child is non-waking, so the notice is given to the wake's notifier.
    h.server().notifier!.deliver({ kind: "attention", wake: false, content: "QUIET-NOTE" });
    const quiet = await h.rewake(); // the watch times out
    assert.doesNotMatch(quiet.text, /QUIET-NOTE/);
    assert.equal(h.hookStop("still waiting"), undefined, "does not block a stop");
    await h.settle();
    await h.taken(a, await h.report(a, "REPORT-A"));
    const loud = await h.rewake();
    assert.match(loud.text, /QUIET-NOTE/);
    await h.stop("final");
    h.verdict("final");
  });

  test("F13 a non-waking notice does not hold a result", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    h.server().notifier!.deliver({ kind: "attention", wake: false, content: "QUIET-NOTE" });
    await h.stop("final");
    assert.deepEqual(
      h.results().map((r) => r.text),
      ["final"],
    );
  });

  test("F14 approving a grandchild's held call passes it up and never grants it here", async (t) => {
    const { h, a } = await held(t);
    const asked = {
      ...h.kidEnvelope(a),
      kind: "approvalRequest" as const,
      toolName: "bash",
      args: { command: "ls" },
      expiresAt: h.w.clock.now() + 600_000,
    };
    await h.store.append(a.mailbox, "approvalRequest", asked);
    h.store.writeState(a.mailbox, {
      ...h.store.readState(a.mailbox)!,
      pendingApproval: { id: asked.id, tool: "bash", expiresAt: asked.expiresAt },
    });
    await h.taken(a, asked.id);
    await h.rewake();
    let reply: { text: string; isError: boolean } | undefined;
    void h
      .tool("answer_tool_call")!
      .call({ agent: "kid-a", decision: "approve", approvalId: asked.id })
      .then((r) => (reply = r));
    const up = () => h.store.list(h.mailbox, ["approvalRequest"]);
    await h.until(() => up().length > 0 || reply !== undefined, "the call is passed up");
    assert.equal(up().length, 1, reply?.text);
    const passed = up()[0]!.record;
    assert.equal(passed.kind === "approvalRequest" && passed.onBehalfOf?.agent, "kid-a");
    assert.equal(h.store.list(a.mailbox, ["approvalAnswer"]).length, 0, "nothing granted yet");
    await h.store.append(h.mailbox, "approvalAnswer", {
      ...h.envelope(),
      kind: "approvalAnswer",
      requestId: h.requestId,
      approvalId: passed.id,
      decision: "deny",
      reason: "no",
      decidedBy: OWNER_SESSION_ID,
    });
    await h.until(() => reply !== undefined, "the answer");
    assert.equal(reply!.isError, true, reply!.text);
    assert.equal(h.store.list(a.mailbox, ["approvalAnswer"]).length, 0);
  });

  test("F15 a watch that times out while children run still leaves the child wakeable", async (t) => {
    const { h, a } = await held(t);
    const timedOut = await h.rewake();
    assert.equal(timedOut.code, 2, "woken for a turn whose stop arms the next watch");
    assert.match(timedOut.text, /still outstanding/);
    await h.stop("still waiting");
    h.notYet();
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
  });

  test("F15 with no children the watch times out silently", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await h.stop("final");
    assert.deepEqual(await h.rewake(), { code: 0, text: "" });
  });

  test("R1 a steer read just before the stop, then a report: no result before both are answered", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.steer("STEER");
    const read = await h.rewake({ enter: false }); // read while the final message is written
    await h.stop("written before the steer");
    h.notYet();
    await h.enter(read.text); // the steer's turn
    await h.taken(a, await h.report(a, "REPORT-A"));
    const report = await h.rewake({ enter: false });
    await h.stop("answer to the steer only");
    h.notYet();
    await h.enter(report.text);
    await h.stop("final");
    h.verdict("final");
  });

  test("R2 an interrupt during a report-woken turn, answered once, leaves nothing waiting", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2); // the report's turn runs
    await h.store.append(h.mailbox, "interrupt", {
      ...h.envelope(),
      kind: "interrupt",
      requestId: h.requestId,
      text: "DO-INSTEAD",
    });
    await h.server().child.runtime.poll();
    assert.match((await h.rewake()).text, /DO-INSTEAD/);
    await h.stop("final");
    h.verdict("final");
    assert.equal((await h.rewake()).code, 0, "a finished request leaves no waiting mark");
  });

  test("R3 a child whose startup is refused, or not done, cannot delegate", async (t) => {
    const limit = serviceWorld();
    const max = limit.settings.delegation.maxAgentDepth;
    limit.cleanup();
    for (const [options, wait, said] of [
      [
        { envDepth: String(max) },
        true,
        /refused this agent's startup.*PELEGATE_DEPTH.*ask the owner/s,
      ],
      [{}, false, /has not finished starting.*Action:/],
    ] as const) {
      const h = await harness(t, wake, options);
      await h.start({ wait });
      let reply: { text: string; isError: boolean } | undefined;
      void h
        .tool("delegate_agent")!
        .call({ definition: "generalist", task: "x", label: "no" })
        .then((r) => (reply = r));
      await h.until(() => reply !== undefined, "the refusal");
      assert.equal(reply!.isError, true);
      assert.match(reply!.text, said);
      assert.equal(h.runs.length, 0);
      await h.server().child.started;
    }
  });

  test("R4 the rewake hook dies after printing, before the text is seen", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake({ enter: false }); // nobody ever sees this text
    await h.stop("written without the report");
    h.notYet();
    // That Stop armed the next watch, which queues the unseen text again.
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
  });

  test("R5 a person's prompt while children work", async (t) => {
    const { h, a } = await held(t);
    h.prompt("how is it going?");
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2); // at a tool boundary of the person's turn
    await h.stop("final");
    h.verdict("final");
  });

  test("R6 an unreadable bootstrap at a restart with reports queued", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.server().child.close();
    writeFileSync(join(h.mailbox, "bootstrap.json"), "{");
    await h.start();
    assert.equal((await h.server().child.started)?.status, "failed");
    assert.equal(h.tool("delegate_agent"), undefined);
    assert.equal((await h.rewake()).code, 2);
    assert.equal(h.count("REPORT-A"), 1, "the queued report still arrives");
    assert.equal(h.results().length, 0);
  });

  test("R9 a settle recorded while no server ran is resolved at the start, and nothing wakes after it", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await h.server().child.close();
    assert.equal(h.hookStop("final"), undefined);
    await h.start();
    await h.settle();
    h.verdict("final");
    assert.deepEqual(await h.rewake(), { code: 0, text: "" });
  });

  test("R10 a turn after the result was sent leaves no waiting mark", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await h.stop("final");
    h.prompt("one more thing");
    await h.stop("about that");
    assert.deepEqual(await h.rewake(), { code: 0, text: "" });
  });

  test("R7 a server death between queueing a report and its processed mark loses nothing", async (t) => {
    const { h, a } = await held(t);
    const dying = h.server();
    dying.noReceipt = true;
    const id = await h.report(a, "REPORT-A");
    await h.taken(a, id);
    assert.equal(h.store.isProcessed(a.mailbox, "owner", id), false);
    dying.dead = true;
    await dying.child.close();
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

  test("R8 an owner text injected again after a server death is queued once", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    await h.delegate("kid-a");
    const marks = t.mock.method(FileMailboxStore.prototype, "markProcessed", async () => {
      throw new Error("the server dies before it saves the mark");
    });
    await h.steer("STEER-ONCE");
    await h.server().child.close();
    marks.mock.restore();
    await h.start();
    await h.pass(2000);
    await h.rewake();
    assert.equal(h.count("STEER-ONCE"), 1);
  });

  test("R11 a server death before the waiting mark is cleared: the next server clears it", async (t) => {
    const h = await harness(t, wake);
    await h.begin();
    h.server().noClear = true;
    await h.stop("final");
    await h.server().child.close();
    writeFileSync(join(h.mailbox, "bootstrap.json"), "{"); // a refused start writes no state
    await h.start();
    assert.deepEqual(await h.rewake(), { code: 0, text: "" });
    h.verdict("final");
  });

  for (const [who, options] of [
    ["with an owner side", {}],
    ["without one", { depth: serviceMaxDepth() }],
  ] as const) {
    test(`B1 an owner steer queued after stop listed the queue holds the result, ${who}`, async (t) => {
      const h = await harness(t, wake, options);
      await h.begin();
      h.server().paused = true;
      assert.equal(h.hookStop("old"), undefined);
      await h.steer("LATE-STEER");
      h.server().paused = false;
      await h.settle();
      h.notYet();
      assert.equal((await h.rewake()).code, 2);
      await h.stop("final");
      h.verdict("final");
    });
  }

  const stuck = (h: Awaited<ReturnType<typeof harness>>) =>
    h.messages().filter((m) => m.text.includes("it has not read"));

  test("B2 a text no watch is left to deliver is reported to the owner once, and still arrives", async (t) => {
    const { h, a } = await held(t);
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake({ enter: false }); // the idle child's watch dies with the text in flight
    await h.pass(100_000);
    assert.equal(stuck(h).length, 0, "not before health.blockedAttentionMs");
    await h.pass(200_000);
    assert.equal(stuck(h).length, 1, "told once");
    assert.match(stuck(h)[0]!.text, /1 message\(s\).*typing any prompt in its terminal/s);
    assert.equal(h.results().length, 0, "still held");
    h.prompt("a person looks in"); // arms a watch again
    await h.stop("noted");
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
    assert.equal(stuck(h).length, 1);
  });

  test("B4 the newest watch is killed with nothing queued, then a report arrives: the owner is told once", async (t) => {
    const { h, a } = await held(t);
    h.killWatch();
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.pass(300_000);
    assert.equal(
      h.count("REPORT-A") + stuck(h).length,
      1,
      "it reaches the child, or the owner hears",
    );
    assert.equal(h.results().length, 0, "still held");
  });

  test("B2b a text queued behind a long turn is reported only once no turn runs", async (t) => {
    const { h, a } = await held(t);
    h.prompt("a long task");
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake({ enter: false });
    await h.pass(300_000);
    assert.equal(stuck(h).length, 0, "not while the turn runs");
    await h.stop("done with the long task");
    h.killWatch();
    await h.pass(300_000);
    assert.equal(stuck(h).length, 1);
  });

  /** A text a watch printed into a turn that then ended with no Stop hook: it was never taken in. */
  async function printedThenLost(h: Awaited<ReturnType<typeof harness>>, a: Kid) {
    h.prompt("a long task");
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.rewake({ enter: false });
  }
  type Kid = Awaited<ReturnType<Awaited<ReturnType<typeof harness>>["delegate"]>>;

  test("E1 Esc after a text was printed and not taken in: the owner is told once, and it still arrives", async (t) => {
    const { h, a } = await held(t);
    await printedThenLost(h, a);
    h.esc();
    await h.pass(600_000);
    assert.equal(stuck(h).length, 1);
    assert.equal(h.results().length, 0, "Esc sends no result: the request stays open");
    h.prompt("a person looks in");
    await h.stop("noted");
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
    assert.equal(stuck(h).length, 1);
  });

  test("E2 Esc with a watch still waiting: it delivers the unseen text by itself", async (t) => {
    const h = await harness(t, wake, { watchMs: 600_000 });
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.stop("waiting on kid-a");
    await printedThenLost(h, a);
    h.prompt("never mind"); // this turn's watch is waiting when Esc is pressed
    h.esc();
    assert.equal((await h.rewake()).code, 2);
    assert.equal(h.count("REPORT-A"), 1);
    await h.stop("final");
    h.verdict("final");
  });

  test("E3 Esc in a turn a report woke: a later report the turn never took in is reported", async (t) => {
    const { h, a } = await held(t);
    const b = await h.delegate("kid-b");
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2); // the report's turn runs
    await h.taken(b, await h.report(b, "REPORT-B"));
    await h.rewake({ enter: false });
    h.esc();
    await h.pass(600_000);
    assert.equal(stuck(h).length, 1);
    assert.equal(h.results().length, 0);
  });

  test("E4 after an interrupt closed the request, a report no hook is left to deliver is reported once", async (t) => {
    cannotQueue(t, "DO-INSTEAD"); // the only way an interrupt now closes the request
    const { h, a } = await held(t);
    h.prompt("a long task");
    await h.store.append(h.mailbox, "interrupt", {
      ...h.envelope(),
      kind: "interrupt",
      requestId: h.requestId,
      text: "DO-INSTEAD",
    });
    await h.server().child.runtime.poll();
    await h.until(() => h.results().length > 0, "the interrupted result");
    h.esc(); // hc sent the terminal its interrupt
    h.killWatch();
    await h.taken(a, await h.report(a, "REPORT-A"));
    await h.pass(600_000);
    assert.equal(stuck(h).length, 1);
    assert.match(stuck(h)[0]!.text, /Check it with inspect_agent/);
    assert.equal(h.results().length, 1, "no second result");
  });

  test("E5 while hc cannot be asked, a running turn is left as it is", async (t) => {
    const { h, a } = await held(t);
    await printedThenLost(h, a);
    h.esc();
    t.mock.method(h.w.hc, "get", async () => {
      throw new Error("hc is unreachable");
    });
    await h.pass(600_000);
    assert.equal(stuck(h).length, 0, "nothing is concluded from no answer");
    assert.equal(h.results().length, 0);
  });

  test("E6 one idle reading during a long turn does not end it", async (t) => {
    const { h, a } = await held(t);
    await printedThenLost(h, a);
    h.status("idle");
    await h.pass(30_000); // health.staleScanMs: exactly one scan
    h.status("working");
    await h.pass(600_000);
    assert.equal(stuck(h).length, 0);
  });

  test("E7 a turn that starts after the first idle reading is not ended by the second", async (t) => {
    const { h, a } = await held(t);
    await printedThenLost(h, a);
    h.status("idle");
    await h.pass(30_000);
    h.prompt("the next turn");
    h.status("idle"); // hc has not yet heard of it
    await h.pass(30_000);
    h.status("working");
    await h.pass(600_000);
    assert.equal(stuck(h).length, 0);
  });

  test("E8 a stop hook killed after it blocked: the text it held still arrives", async (t) => {
    const h = await harness(t, wake, { watchMs: 600_000 });
    await h.begin();
    const a = await h.delegate("kid-a");
    h.killWatch(); // only the stop hook finds the report
    await h.taken(a, await h.report(a, "REPORT-A"));
    h.killedStop("waiting on kid-a");
    assert.equal(h.count("REPORT-A"), 0, "Claude Code never had the reason");
    assert.equal((await h.rewake()).code, 2); // the watch of the same Stop event
    assert.equal(h.count("REPORT-A"), 1);
    await h.stop("final");
    h.verdict("final");
  });

  test("B3 a watch that times out between the stop and the poll still leaves the child wakeable", async (t) => {
    const h = await harness(t, wake, { watchMs: 3000 });
    await h.begin();
    const a = await h.delegate("kid-a");
    h.server().paused = true;
    assert.equal(h.hookStop("waiting"), undefined);
    const timedOut = await h.rewake(); // the Stop's watch, before the server has read the settle
    assert.equal(timedOut.code, 2, "woken between the stop and the poll");
    h.server().paused = false;
    await h.settle();
    h.notYet();
    await h.stop("still waiting");
    await h.taken(a, await h.report(a, "REPORT-A"));
    assert.equal((await h.rewake()).code, 2);
    await h.stop("final");
    h.verdict("final");
  });
}

const ownerToolsOf = (h: Awaited<ReturnType<typeof harness>>) =>
  ["delegate_agent", "list_agents"].filter((name) => h.tool(name) !== undefined);

test("offer: a child with no definitions and no agents gets no owner tools, but the owner side runs", async (t) => {
  const h = await harness(t, openChildWake, { allowed: [] });
  await h.begin();
  assert.deepEqual(ownerToolsOf(h), []);
  assert.ok(h.tool("notify_owner"));
  assert.ok(h.server().notifier !== undefined, "the owner side was built");
});

test("offer: a child that lost its definitions keeps the tools for its agents and gets their reports", async (t) => {
  const h = await harness(t, openChildWake);
  await h.begin();
  const a = await h.delegate("kid-a");
  await h.stop("waiting on kid-a");
  await h.server().child.close();
  const release = h.store.claim(h.mailbox);
  h.store.writeBootstrap(h.mailbox, {
    ...h.store.readBootstrap(h.mailbox)!,
    allowedDefinitions: [],
  });
  release();
  await h.start();
  assert.deepEqual(ownerToolsOf(h), ["delegate_agent", "list_agents"]);
  await h.taken(a, await h.report(a, "REPORT-A"));
  assert.equal((await h.rewake()).code, 2);
  await h.stop("final");
  h.verdict("final");
});

test("offer: a child whose startup was refused cannot use the tools, and the cause is quoted", async (t) => {
  const h = await harness(t, openChildWake);
  const release = h.store.claim(h.mailbox);
  h.store.writeBootstrap(h.mailbox, {
    ...h.store.readBootstrap(h.mailbox)!,
    childSessionId: "another-session",
  });
  release();
  await h.start();
  const reply = await h.tool("list_agents")!.call({});
  assert.equal(reply.isError, true);
  assert.match(reply.text, /refused this agent's startup.* Cause: ".*"$/);
});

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

/** STOP_BLOCK_LIMIT of cli/child-hook.ts: consecutive stop blocks the hook issues. */
const STOP_BLOCK_LIMIT = 7;

scenarios(process.env.PELEGATE_SCENARIO_WAKE === "naive" ? naiveWake : openChildWake);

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

/** Calls a tool while the fake clock runs. */
async function answer(
  h: Awaited<ReturnType<typeof harness>>,
  name: string,
  args: Record<string, unknown>,
) {
  let reply: { text: string; isError: boolean } | undefined;
  void h
    .tool(name)!
    .call(args)
    .then((r) => (reply = r));
  await h.until(() => reply !== undefined, name);
  return reply!;
}

test("the bootstrap, not PELEGATE_ALLOWED_DEFINITIONS, decides what may be delegated to", async (t) => {
  const h = await harness(t, openChildWake, { envAllowed: "generalist,other-thing" });
  const agents = join(h.ctx.agentDir, "pelegate", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(
    join(agents, "other-thing.md"),
    "---\nname: other-thing\ndescription: d\n---\nlook\n",
  );
  await h.begin();
  const refused = await answer(h, "delegate_agent", {
    definition: "other-thing",
    task: "look",
    label: "no",
  });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /may only delegate to: generalist/);
  assert.equal(h.runs.length, 0);
  assert.doesNotMatch((await answer(h, "list_agents", {})).text, /other-thing/);
});

const failingStart = (owner: ChildOwner): ChildOwner => ({
  ...owner,
  start: () => Promise.reject(new Error("no <socket>")),
});
const UNREACHABLE = "Reports from your agents cannot reach you";
const warnings = (h: Awaited<ReturnType<typeof harness>>) =>
  h.messages().filter((m) => m.text.startsWith("Warning: this agent could not start"));
const scans = async (h: Awaited<ReturnType<typeof harness>>, count: number) => {
  for (let i = 0; i < count; i++) {
    await h.w.clock.advanceAsync(h.w.settings.health.staleScanMs);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await h.server().child.runtime.whenIdle();
};

test("owner services that do not start: delegation is refused, the owner is told once, the result goes", async (t) => {
  const h = await harness(t, openChildWake, { wrapOwner: failingStart });
  await h.begin();
  for (const name of ["delegate_agent", "list_agents"]) {
    const reply = await answer(h, name, { definition: "generalist", task: "x", label: "x" });
    assert.equal(reply.isError, true);
    assert.match(reply.text, /could not start the services.* Action: .* Cause: "no <socket>"$/);
  }
  assert.equal(h.runs.length, 0);
  assert.equal(h.count(UNREACHABLE), 0, "nothing was held, so there is nothing to wake for");
  await h.stop("final");
  h.verdict("final");
  await scans(h, 3);
  assert.equal(warnings(h).length, 1);
  assert.match(warnings(h)[0]!.text, /Cause: "no <socket>"$/);
  assert.doesNotMatch(warnings(h)[0]!.text, /not stopped/);
});

test("owner services that do not start after a restart: the held result goes, the agents are named and kept", async (t) => {
  let broken = false;
  const h = await harness(t, openChildWake, {
    wrapOwner: (owner) => (broken ? failingStart(owner) : owner),
  });
  await h.begin();
  const a = await h.delegate("kid-a");
  await h.stop("waiting on kid-a");
  h.notYet();
  await h.server().child.close();
  broken = true;
  await h.start();
  assert.equal((await h.rewake()).code, 2);
  assert.equal(h.count(UNREACHABLE), 1);
  await h.stop("final");
  h.verdict("final");
  assert.match(warnings(h)[0]!.text, /Still working and not stopped: kid-a\./);
  assert.notEqual(h.store.readState(a.mailbox)!.activeRequestId, undefined);
});

test("owner services that do not start: a warning that could not be sent is sent at a later scan", async (t) => {
  const refused = t.mock.method(ChildRuntime.prototype, "notifyOwner", async () =>
    fail("retired", "no", "wait"),
  );
  const h = await harness(t, openChildWake, { wrapOwner: failingStart });
  await h.begin();
  assert.equal(warnings(h).length, 0);
  refused.mock.restore();
  await scans(h, 2);
  assert.equal(warnings(h).length, 1);
});

test("owner services that fail partway through their start are stopped, so no report arrives", async (t) => {
  const h = await harness(t, openChildWake);
  await h.begin();
  const a = await h.delegate("kid-a");
  await h.stop("waiting on kid-a");
  await h.server().child.close();
  // The watcher of this agent's own agents is running when the start fails.
  const start = MessagingServiceImpl.prototype.start;
  t.mock.method(MessagingServiceImpl.prototype, "start", async function (this: object, s: never) {
    await start.call(this, s);
    throw new Error("no socket");
  });
  await h.start();
  assert.equal((await h.rewake()).code, 2);
  await h.report(a, "REPORT-A");
  await h.pass(10_000);
  await h.rewake();
  assert.equal(h.count("REPORT-A"), 0);
});

test("a wake text that cannot be queued does not lose the owner's warning", async (t) => {
  let broken = false;
  const h = await harness(t, openChildWake, {
    wrapOwner: (owner) => (broken ? failingStart(owner) : owner),
  });
  await h.begin();
  await h.delegate("kid-a");
  await h.stop("waiting on kid-a");
  await h.server().child.close();
  broken = true;
  const append = FileQueue.prototype.append;
  t.mock.method(FileQueue.prototype, "append", function (this: FileQueue<unknown>, v: unknown) {
    if (JSON.stringify(v).includes(UNREACHABLE)) throw new Error("disk full");
    return append.call(this, v);
  });
  await h.start();
  await scans(h, 3);
  assert.equal(warnings(h).length, 1);
});

test("an invalid settings snapshot gives no owner tools and names that cause", async (t) => {
  const h = await harness(t, openChildWake, { snapshot: { delegation: { maxAgentDepth: "x" } } });
  await h.start();
  assert.deepEqual(ownerToolsOf(h), []);
  const logged = h.w.logger.at("error").map((line) => line.message);
  assert.ok(logged.some((m) => /settings snapshot .* is invalid.* Cause: ".+"$/.test(m)));
  assert.ok(!logged.some((m) => m.includes("could not read the owner's bootstrap record")));
});

test("the result waits for a notice that is still to be merged", async (t) => {
  t.mock.method(CoalescingNotifier.prototype, "pending", () => 1);
  const h = await harness(t, openChildWake);
  await h.begin();
  await h.stop("final");
  assert.equal(h.results().length, 0);
});

test("delegate_agent goes through the runtime's delegation gate", async (t) => {
  t.mock.method(ChildRuntime.prototype, "gateDelegation", () => ({
    delegate: async () => fail("retired", "this agent is retired", "hand off"),
  }));
  const h = await harness(t, openChildWake);
  await h.begin();
  const reply = await answer(h, "delegate_agent", {
    definition: "generalist",
    task: "x",
    label: "x",
  });
  assert.equal(reply.isError, true);
  assert.match(reply.text, /this agent is retired/);
  assert.equal(h.runs.length, 0);
});

test("a withdrawn run grant is passed on to the agents below", async (t) => {
  const revoked: string[] = [];
  const h = await harness(t, openChildWake, {
    wrapOwner: (owner) => ({
      ...owner,
      revokeBelow: async (tool) => {
        revoked.push(tool);
        return [];
      },
    }),
  });
  await h.begin();
  await h.store.append(h.mailbox, "approvalAnswer", {
    ...h.envelope(),
    kind: "approvalAnswer",
    requestId: h.requestId,
    decision: "revoke",
    toolName: "bash",
    decidedBy: "owner",
  });
  await scans(h, 2);
  assert.deepEqual(revoked, ["bash"]);
});

// After a failed start or a dead server the owner record says "left", so while the session lives only
// this parent terminal keeps another session from stopping its agents as orphans (recovery.ts).
test("an agent of the child is launched with the child's own terminal as its parent", async (t) => {
  const h = await harness(t, openChildWake);
  await h.begin();
  const a = await h.delegate("kid-a");
  assert.notEqual(h.ctx.terminalId, undefined);
  assert.equal(a.run.parent, h.ctx.terminalId);
});
