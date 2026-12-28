// Failure scenarios of a delegated Claude Code child that has children of its own (#76). Drives only
// openChildMcp, childRewake, childStop and the mailbox files, so the same tests judge any wake design:
// PELEGATE_SCENARIO_WAKE=naive runs those that take scenarioWake against a deliberately wrong wake,
// which must fail. The tests are in ../claude-child-delegation-*.test.ts; this module is their harness.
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
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { openChildWake, type OpenChildWake } from "../../src/adapters/claude-owner-notifier.ts";
import { ClaudeChildSession } from "../../src/adapters/claude-child-session.ts";
import {
  childPrompt,
  childRewake,
  childStop,
  type ChildContext,
} from "../../src/cli/child-main.ts";
import { openChildMcp, type ChildMcp } from "../../src/cli/child-mcp.ts";
import { parseHookInput } from "../../src/cli/hook.ts";
import type { ChildOwner, OpenChildOwner } from "../../src/cli/mcp-tools.ts";
import { childOwner } from "../../src/cli/owner-main.ts";
import { KINDS } from "../../src/kinds/registry.ts";
import type { Env, Notifier } from "../../src/ports/runtime.ts";
import type { HcRunParams } from "../../src/ports/hc.ts";
import type { TraceSink } from "../../src/ports/trace.ts";
import { serializeSettings } from "../../src/settings/resolve.ts";
import { agentLabels } from "../../src/services/shared/hc-labels.ts";
import { createProcessJournal } from "../../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { OWNER_SESSION_ID, SCOPE_ID, TEST_VERSION, serviceWorld } from "./service-harness.ts";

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

export const RUN = "11111111-1111-4111-8111-111111111111";

export const LABEL = "worker";

export const SESSION = "22222222-2222-4222-8222-222222222222";

export const PI = "/opt/pi/bin/pi";

export const NO_TOOLS_WAIT = { maxMs: 0, settleMs: 0 };

/** The clock step while waiting, and how many steps before the wait counts as never ending. */
export const STEP_MS = 100;

export const MAX_STEPS = 900;

/** How long an armed watch waits before it times out, unless a test says otherwise. */
export const WATCH_MS = 60_000;

export const promptHook = process.env.PELEGATE_SCENARIO_PROMPT !== "off";

/** A rewake text as `hook prompt` saw it in the live run: inside other text, partly escaped. */
export const wrapped = (text: string) =>
  `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "pelegate": ${text.replaceAll("<", "&lt;")}\n</system-reminder>\n`;

export interface Options {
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
  /** The recorder of the child's process, as cli/session-main.ts hands it to both sides. */
  trace?: TraceSink;
}

/** The wake design under test: the real one, or the wrong one the switch asks for. */
export const scenarioWake: OpenChildWake =
  process.env.PELEGATE_SCENARIO_WAKE === "naive" ? naiveWake : openChildWake;

function wrapping(open: OpenChildOwner, wrap: Options["wrapOwner"]): OpenChildOwner {
  return (input) => {
    const built = open(input);
    return built.owner && wrap ? { ...built, owner: wrap(built.owner) } : built;
  };
}

export async function harness(t: TestContext, openWake: OpenChildWake, options: Options = {}) {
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
  const traceSink = options.trace ? { trace: options.trace } : {};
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
    PELEGATE_CHILD_TURN_HOOKS: "1",
    PELEGATE_WATCH_BACKSTOP_MS: "10000",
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
      ...traceSink,
      realCwd: () => "/work",
      owner: wrapping(
        childOwner({
          env: { PATH: "/usr/bin" },
          extensionPath: "/opt/pelegate/src/index.ts",
          claudeMainPath: "/opt/pelegate/src/cli/main.ts",
          bundledAgentsDir: join(import.meta.dirname, "..", "..", "src", "definitions", "agents"),
          host: {
            resolveCommand: async (command) => (command === "pi" ? PI : undefined),
            pathKind: async (path) => (path === "/work" ? "directory" : "missing"),
            runCommand: async () => ({ ok: true, stdout: "[]" }),
            readClaudeSettings: async () => ({ ok: true, files: [] }),
          },
          agentDir,
          cwd: "/work",
          projectTrusted: false,
          hc: w.hc,
          ...traceSink,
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

/** The queue refuses the text holding `marker`, as a full disk would. */
export function cannotQueue(t: TestContext, marker: string): void {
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

export function heldBy(wake: OpenChildWake) {
  /** Ready for most scenarios: one child of this child works, and this child's turn has ended. */
  async function held(t: TestContext) {
    const h = await harness(t, wake);
    await h.begin();
    const a = await h.delegate("kid-a");
    await h.stop("waiting on kid-a");
    h.notYet();
    return { h, a };
  }
  return held;
}

export const stuck = (h: Awaited<ReturnType<typeof harness>>) =>
  h.messages().filter((m) => m.text.includes("it has not read"));

/** A text a watch printed into a turn that then ended with no Stop hook: it was never taken in. */
export async function printedThenLost(h: Awaited<ReturnType<typeof harness>>, a: Kid) {
  h.prompt("a long task");
  await h.taken(a, await h.report(a, "REPORT-A"));
  await h.rewake({ enter: false });
}

export type Kid = Awaited<ReturnType<Awaited<ReturnType<typeof harness>>["delegate"]>>;

export const ownerToolsOf = (h: Awaited<ReturnType<typeof harness>>) =>
  ["delegate_agent", "list_agents"].filter((name) => h.tool(name) !== undefined);

/** Calls a tool while the fake clock runs. */
export async function answer(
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

export const scans = async (h: Awaited<ReturnType<typeof harness>>, count: number) => {
  for (let i = 0; i < count; i++) {
    await h.w.clock.advanceAsync(h.w.settings.health.staleScanMs);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await h.server().child.runtime.whenIdle();
};
