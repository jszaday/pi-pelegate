import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { shortRoot } from "../../test/support/short-root.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { FakeHc } from "../../test/support/fake-hc.ts";
import { fakeProcesses } from "../../test/support/fake-processes.ts";
import { FakeIds } from "../../test/support/fake-ids.ts";
import { CapturingLogger, ownerIdentity } from "../../test/support/service-harness.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { KINDS } from "../kinds/registry.ts";
import type { HcRunParams } from "../ports/hc.ts";
import type { PeerService } from "../ports/services.ts";
import { MessagingServiceImpl } from "../services/messaging.ts";
import { RecoveryService } from "../services/recovery.ts";
import { TOOLS } from "../tools/registry.ts";
import { createProcessJournal } from "../store/journal-notifier.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { readJournal } from "../../test/support/journal-notices.ts";
import { createMcpServer } from "./mcp.ts";
import {
  keepWholeText,
  openOwnerWakeQueue,
  ownerWakeKey,
} from "../adapters/claude-owner-notifier.ts";
import { FileEvidenceStore } from "../store/evidence.ts";
import { openOwnerMcp } from "./owner-main.ts";
import { statusLine } from "./status-line.ts";

const PI = "/opt/pi/bin/pi";
const CLAUDE = "/opt/claude/bin/claude";
const SESSION = "claude-owner-session";
/** A bound for `until` over real file calls; reached only when the work never finishes. */
const FILE_TURNS = 5000;

const noPeers: PeerService = {
  start: async () => undefined,
  stop: async () => undefined,
  list: async () => ({ ok: true, value: { peers: [], disconnected: [] } }) as never,
  message: async () => {
    throw new Error("unused");
  },
};

/** An owner MCP over the fake hc and a temp agent dir; a launched child reports `ready` at once. */
function fixture(
  t: TestContext,
  options: { projectTrusted?: boolean; terminalId?: string; projectDefinition?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-owner-main-"));
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "work");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const clock = new FakeClock(1700000000000);
  const logger = new CapturingLogger();
  const settings = settingsWith();
  const hc = new FakeHc({
    now: () => clock.now(),
    coreId: "core-1",
    programFor: (argv) => (argv.includes(PI) ? "pi" : "plain"),
  });
  const store = new FileMailboxStore({
    mailboxRoot: join(agentDir, "pelegate", "mailboxes"),
    peersRoot: join(agentDir, "pelegate", "peers"),
    locksDir: join(agentDir, "pelegate", "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock,
    logger,
  });
  // The owner's own terminal ("t1" in the fake), the parent its children launch from.
  if (options.terminalId !== undefined)
    void hc.run({
      argv: ["claude"],
      cwd,
      env: {},
      labels: {},
      outlive_parent: false,
      no_notify: false,
    });
  const runs: HcRunParams[] = [];
  const realRun = hc.run.bind(hc);
  hc.run = async (params, signal) => {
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
        at: clock.now(),
      });
    }
    return terminal;
  };
  const alerts: string[] = [];
  const identity = ownerIdentity({
    sessionId: SESSION,
    scopeId: SESSION,
    cwd,
    agentDir,
    ...(options.terminalId !== undefined ? { terminalId: options.terminalId } : {}),
  });
  // The process journal cli/session-main.ts builds once and hands to the owner (#254); drained at once.
  const journal = createProcessJournal({
    dataRoot: join(agentDir, "pelegate"),
    settings: () => settings,
    clock,
    host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "0.0.0-test",
    schedule: (fn) => fn(),
  });
  if (options.projectDefinition !== undefined) {
    const root = join(cwd, ".pi", "pelegate", "agents");
    const name = options.projectDefinition;
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, `${name}.md`), `---\nname: ${name}\ndescription: ${name}\n---\n`);
  }
  const owner = openOwnerMcp({
    journal,
    env: { PATH: "/usr/bin" },
    extensionPath: "/opt/pelegate/src/index.ts",
    claudeMainPath: "/opt/pelegate/src/cli/main.ts",
    bundledAgentsDir: join(import.meta.dirname, "..", "definitions", "agents"),
    host: {
      resolveCommand: async (command) =>
        command === "pi" ? PI : command === "claude" ? CLAUDE : undefined,
      pathKind: async (path) => (path === cwd ? "directory" : "missing"),
      runCommand: async () => ({ ok: true, stdout: "[]" }),
      readClaudeSettings: async () => ({ ok: true, files: [] }),
    },
    agentDir,
    cwd,
    clock,
    ids: new FakeIds(),
    logger,
    pelegateVersion: "0.0.0-test",
    settings,
    identity,
    hc,
    peers: noPeers,
    projectTrusted: options.projectTrusted ?? false,
    alert: (text, level) => alerts.push(`${level}: ${text}`),
  });
  const server = createMcpServer({
    tools: owner.tools,
    info: { name: "pelegate", version: "0" },
    log: () => undefined,
  });
  t.after(async () => {
    await owner.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const rpc = async (method: string, params?: unknown) =>
    JSON.parse((await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })))!);
  const call = async (name: string, args: unknown) =>
    (await rpc("tools/call", { name, arguments: args })).result as {
      isError?: boolean;
      content: { text: string }[];
    };
  /**
   * Drives the fake clock and the event loop until `done`, as the watcher's poll would. Work that
   * waits on real file calls needs more `turns`: the fake clock does not hurry the disk.
   */
  const until = async (done: () => boolean, turns = 50) => {
    for (let i = 0; i < turns && !done(); i++) {
      await new Promise<void>((r) => setImmediate(r));
      clock.advance(settings.mailbox.watchFallbackPollMs);
    }
    assert.ok(done(), "condition not reached");
  };
  const writeDefinition = (root: string, name: string, extra = "") => {
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, `${name}.md`),
      `---\nname: ${name}\ndescription: ${name} agent\n${extra}---\nYou are ${name}.\n`,
    );
  };
  return {
    agentDir,
    cwd,
    clock,
    settings,
    hc,
    store,
    runs,
    alerts,
    owner,
    journal,
    rpc,
    call,
    until,
    writeDefinition,
  };
}

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("\n");

test("the owner MCP lists every owner tool and whoami, with the peer tools among them", async (t) => {
  const x = fixture(t);
  const { tools } = (await x.rpc("tools/list")).result as { tools: { name: string }[] };
  const names = tools.map((tool) => tool.name);
  for (const def of TOOLS) assert.ok(names.includes(def.name), `${def.name} is served`);
  assert.ok(names.includes("whoami"));
  for (const name of ["delegate_agent", "resume_agent", "steer_agent", "stop_agent"])
    assert.ok(names.includes(name), name);
});

test("whoami in owner mode reports the Claude session as owner scope at depth 0", async (t) => {
  const x = fixture(t);
  const reply = text(await x.call("whoami", {}));
  assert.match(reply, new RegExp(SESSION));
});

test("delegate_agent through MCP launches a pi child with the pi argv and no inherited --model", async (t) => {
  const x = fixture(t);
  const reply = await x.call("delegate_agent", {
    definition: "generalist",
    task: "look",
    label: "kid",
  });
  assert.notEqual(reply.isError, true, text(reply));
  const run = x.runs[0]!;
  assert.equal(run.argv[3], PI);
  assert.ok(run.argv.includes("--extension"));
  assert.ok(run.argv.includes("/opt/pelegate/src/index.ts"));
  assert.ok(!run.argv.includes("--model"), "a Claude owner has no model to inherit");
  assert.equal(run.env.PELEGATE_OWNER_SESSION_ID, SESSION);
  assert.equal(run.env.PELEGATE_SCOPE, SESSION);
  assert.equal(run.env.PELEGATE_DEPTH, "1");
});

test("delegate_agent through MCP launches a Claude child with this process's node and main.ts", async (t) => {
  const x = fixture(t);
  x.writeDefinition(join(x.agentDir, "pelegate", "agents"), "claudey", "harness: claude\n");
  const reply = await x.call("delegate_agent", { definition: "claudey", task: "go", label: "cl" });
  assert.notEqual(reply.isError, true, text(reply));
  const run = x.runs[0]!;
  assert.equal(run.argv[3], CLAUDE);
  assert.ok(!run.argv.includes("--extension"));
  const mcpConfig = JSON.parse(run.argv[run.argv.indexOf("--mcp-config") + 1]!) as {
    mcpServers: { pelegate: { command: string; args: string[] } };
  };
  assert.equal(mcpConfig.mcpServers.pelegate.command, process.execPath);
  assert.equal(mcpConfig.mcpServers.pelegate.args[0], "/opt/pelegate/src/cli/main.ts");
});

test("a result written by a child reaches the owner wake queue through the watcher and notifier", async (t) => {
  const x = fixture(t);
  await x.owner.started;
  const reply = await x.call("delegate_agent", {
    definition: "generalist",
    task: "look",
    label: "kid",
  });
  assert.notEqual(reply.isError, true, text(reply));
  const run = x.runs[0]!;
  assert.deepEqual(x.owner.wake.list(), [], "nothing queued before the child answers");
  const mailbox = run.env.PELEGATE_MAILBOX!;
  await x.store.append(mailbox, "result", {
    version: 1,
    kind: "result",
    id: "99999999-9999-4999-8999-999999999999",
    runId: run.env.PELEGATE_RUN_ID!,
    ownerSessionId: SESSION,
    scopeId: SESSION,
    label: "kid",
    createdAt: x.clock.now(),
    requestId: "88888888-8888-4888-8888-888888888888",
    piSessionId: "child-session",
    outcome: "completed",
    text: "found it in src/a.ts",
    completedAt: x.clock.now(),
  });
  await x.until(() => x.owner.wake.list().length > 0);
  const [entry] = x.owner.wake.list();
  assert.match(entry!.value.text, /found it in src\/a\.ts/);
  assert.equal(entry!.value.wake, true);
});

test("the status line shows the agents list_agents lists, until the owner closes", async (t) => {
  const x = fixture(t);
  await x.owner.started;
  const dataRoot = join(x.agentDir, "pelegate");
  // The server's environment here has no hc terminal, so the session id names the file.
  const place = { dataRoot, host: hostname(), env: {}, sessionId: SESSION };
  let line = await statusLine(place, x.clock.now());
  assert.equal(line, "");
  const untilLine = (done: () => boolean) =>
    x.until(() => {
      void statusLine(place, x.clock.now()).then((now) => (line = now));
      return done();
    }, FILE_TURNS);
  for (const label of ["kid", "sib"]) {
    const reply = await x.call("delegate_agent", { definition: "generalist", task: "go", label });
    assert.notEqual(reply.isError, true, text(reply));
  }
  await untilLine(() => line.includes("sib"));
  const listed = text(await x.call("list_agents", {}));
  for (const label of ["kid", "sib"]) assert.match(listed, new RegExp(`^- ${label}: `, "m"));
  // The terminal of one goes away: both say so.
  const run = x.runs.find((r) => r.env.PELEGATE_LABEL === "kid")!;
  const { terminals } = await x.hc.list({ all: true });
  const gone = terminals.find((term) => term.labels["pelegate.run"] === run.env.PELEGATE_RUN_ID)!;
  await x.hc.kill(gone.address);
  await untilLine(() => line.startsWith("kid exited"));
  assert.match(line, / · sib (starting|working|unknown|settling)/);
  assert.match(text(await x.call("list_agents", {})), /^- kid: .*lifecycle exited/m);
  await x.owner.close();
  assert.equal(await statusLine(place, x.clock.now()), "");
});

/** A child's result for the owner, written to its mailbox as the child's `result` injection would be. */
async function childReplies(x: ReturnType<typeof fixture>) {
  await x.owner.started;
  const reply = await x.call("delegate_agent", {
    definition: "generalist",
    task: "look",
    label: "kid",
  });
  assert.notEqual(reply.isError, true, text(reply));
  const run = x.runs[0]!;
  await x.store.append(run.env.PELEGATE_MAILBOX!, "result", {
    version: 1,
    kind: "result",
    id: "99999999-9999-4999-8999-999999999999",
    runId: run.env.PELEGATE_RUN_ID!,
    ownerSessionId: SESSION,
    scopeId: SESSION,
    label: "kid",
    createdAt: x.clock.now(),
    requestId: "88888888-8888-4888-8888-888888888888",
    piSessionId: "child-session",
    outcome: "completed",
    text: "found it after the clear",
    completedAt: x.clock.now(),
  });
  await x.until(() => x.owner.wake.list().length > 0);
}

test("after /clear the hook, under a new session id, reads the notice the server queued under the old one", async (t) => {
  const x = fixture(t, { terminalId: "t1" });
  await childReplies(x);
  const dataRoot = join(x.agentDir, "pelegate");
  // The hook payload now carries a new session id; the terminal is the same.
  const hook = openOwnerWakeQueue(
    dataRoot,
    ownerWakeKey({ sessionId: "after-clear-session", terminalId: "t1" }),
  );
  assert.match(hook.list()[0]!.value.text, /found it after the clear/);
});

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));

/** Runs the real `hook rewake` as Claude Code would after /clear: a fresh session id on stdin. */
function runRewakeHook(dir: string, terminalId: string, sessionId: string, timeoutMs = 3000) {
  const socket = join(dir, "hc.sock");
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    PI_CODING_AGENT_DIR: join(dir, "agent"),
    HC_SOCKET: socket,
    HC_TERMINAL_SOCKET: socket,
    HC_TERMINAL_ID: terminalId,
  };
  return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [MAIN, "hook", "rewake", "--timeout-ms", String(timeoutMs)],
      {
        env,
      },
    );
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
    child.stdin.end(
      JSON.stringify({ session_id: sessionId, hook_event_name: "SessionStart", source: "clear" }),
    );
  });
}

test("the real hook rewake, given a new session id in the same terminal, delivers the server's notice", async (t) => {
  const dir = shortRoot(t);
  // What the owner server (spawned under the old session) queued, keyed as it keys it.
  const queue = openOwnerWakeQueue(
    join(dir, "agent", "pelegate"),
    ownerWakeKey({ sessionId: SESSION, terminalId: "t1", hcEndpoint: join(dir, "hc.sock") }),
  );
  queue.append({ text: "kid finished: after clear", wake: true, kind: "result", at: 1 });
  const same = await runRewakeHook(dir, "t1", "new-session-after-clear");
  assert.equal(same.code, 2, same.stderr);
  assert.match(same.stderr, /kid finished: after clear/);
  assert.deepEqual(queue.list(), []);
});

test("the real hook rewake in another terminal does not read the notice; negative control", async (t) => {
  const dir = shortRoot(t);
  const queue = openOwnerWakeQueue(
    join(dir, "agent", "pelegate"),
    ownerWakeKey({ sessionId: SESSION, terminalId: "t1", hcEndpoint: join(dir, "hc.sock") }),
  );
  queue.append({ text: "kid finished: after clear", wake: true, kind: "result", at: 1 });
  // A hook in the wrong terminal finds nothing and waits out its whole timeout, so the timeout is
  // short: a hook that wrongly read the queue would exit 2 on its first look, not after the wait.
  const other = await runRewakeHook(dir, "t2", "new-session-after-clear", 200);
  assert.notEqual(other.code, 2, other.stderr);
  assert.doesNotMatch(other.stderr, /kid finished/);
  assert.equal(queue.list().length, 1);
});

test("without a terminal the hook's queue differs after /clear; another terminal never sees it", async (t) => {
  const x = fixture(t, { terminalId: "t1" });
  await childReplies(x);
  const dataRoot = join(x.agentDir, "pelegate");
  const other = openOwnerWakeQueue(
    dataRoot,
    ownerWakeKey({ sessionId: SESSION, terminalId: "t2" }),
  );
  assert.deepEqual(other.list(), []);
  const noTerminal = openOwnerWakeQueue(
    dataRoot,
    ownerWakeKey({ sessionId: "after-clear-session" }),
  );
  assert.deepEqual(noTerminal.list(), []);
});

test("project definitions load only when the project is trusted; negative control", async (t) => {
  for (const [trusted, ok] of [
    [false, false],
    [true, true],
  ] as const) {
    const x = fixture(t, { projectTrusted: trusted });
    x.writeDefinition(join(x.cwd, ".pi", "pelegate", "agents"), "projonly");
    const reply = await x.call("delegate_agent", {
      definition: "projonly",
      task: "go",
      label: "p",
    });
    assert.equal(reply.isError !== true, ok, `${trusted}: ${text(reply)}`);
  }
});

for (const [how, projectTrusted, flag] of [
  ["not trusted", false, "--no-approve"],
  ["trusted", true, "--approve"],
] as const) {
  test(`a pi child of a Claude owner, in a project ${how}, starts with ${flag}`, async (t) => {
    const x = fixture(t, { projectTrusted });
    await x.call("delegate_agent", { definition: "generalist", task: "go", label: "p" });
    const flags = x.runs[0]!.argv.filter((a) => a === "--approve" || a === "--no-approve");
    assert.deepEqual(flags, [flag]);
  });
}

test("an unread .pi/pelegate folder is alerted once and listed; a project definition is named", async (t) => {
  for (const projectTrusted of [false, true]) {
    const x = fixture(t, { projectTrusted, projectDefinition: "projonly" });
    const listed = text(await x.call("list_agents", {}));
    await x.call("list_agents", {});
    const notices = x.alerts.filter((alert) => alert.includes("was not loaded"));
    assert.equal(notices.length, projectTrusted ? 0 : 1, x.alerts.join("\n"));
    assert.equal(listed.includes("was not loaded"), !projectTrusted, listed);
    if (projectTrusted) {
      const out = await x.call("delegate_agent", { definition: "projonly", task: "go" });
      assert.match(text(out), /definition: from this project \(.*projonly\.md\)/);
      const global = await x.call("delegate_agent", { definition: "generalist", task: "go" });
      assert.doesNotMatch(text(global), /from this project/);
    }
  }
});

test("close stops the services once, is idempotent and hands on a notice still being held", async (t) => {
  const x = fixture(t);
  const stop = t.mock.method(MessagingServiceImpl.prototype, "stop");
  await x.owner.started;
  x.owner.side.coalescer.deliver({ kind: "result", content: "kid is done", wake: true });
  assert.deepEqual(x.owner.wake.list(), [], "control: held for others that may join it");
  assert.ok(x.clock.pending > 0, "control: the services run timers");
  await x.owner.close();
  await x.owner.close();
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(x.clock.pending, 0, "no service is left running");
  assert.deepEqual(
    x.owner.wake.list().map((entry) => entry.value.text),
    ["kid is done"],
    "the next hook wakes Claude with it",
  );
  assert.deepEqual(x.alerts, []);
});

test("a background start that fails is alerted with its cause and the action", async (t) => {
  t.mock.method(RecoveryService.prototype, "recover", async () => {
    throw new Error("the state directory is gone");
  });
  const x = fixture(t);
  await x.owner.started;
  assert.equal(x.alerts.length, 1);
  assert.match(x.alerts[0]!, /^error: .*the state directory is gone.*restart/);
});

test("a Claude owner sweeps its data root and stops an agent by letting it shut down", async (t) => {
  const x = fixture(t);
  const signalled = fakeProcesses(t, x.hc);
  await x.owner.started;
  const started = await x.call("delegate_agent", {
    definition: "generalist",
    task: "look",
    label: "kid",
  });
  assert.notEqual(started.isError, true, text(started));

  // Debris of a crashed write, older than the retention period. The first sweep runs as soon as the
  // clock moves, which nothing has done yet.
  const debris = join(x.runs[0]!.env.PELEGATE_MAILBOX!, ".state.json.aaa.tmp");
  writeFileSync(debris, "partial");
  const old = (x.clock.now() - x.settings.mailbox.retentionMs - 1) / 1000;
  utimesSync(debris, old, old);
  await x.until(() => !existsSync(debris), FILE_TURNS);

  let stopped: Awaited<ReturnType<typeof x.call>> | undefined;
  void x.call("stop_agent", { agent: "kid" }).then((r) => (stopped = r));
  await x.until(() => stopped !== undefined, FILE_TURNS);
  assert.notEqual(stopped!.isError, true, text(stopped!));
  assert.equal(signalled.length, 1);
  assert.deepEqual(x.hc.callsTo("terminal.kill"), [], "nothing was left to kill");
});

// #254: cli/session-main.ts builds one journal per process and passes it as `journal`; the owner's stores must
// announce through it.
test("the owner's stores announce their writes through the journal dep", async (t) => {
  const x = fixture(t);
  await x.owner.started;
  const out = await x.call("delegate_agent", {
    definition: "generalist",
    task: "go",
    label: "kid",
  });
  assert.notEqual(out.isError, true, text(out));
  assert.ok(x.journal.notices.stats().written > 0, "the delegation's store writes were announced");
  const series = readJournal(join(x.agentDir, "pelegate"));
  assert.equal(series.length, 1, "one series for the owner process");
  assert.ok(series[0]!.notices.length > 0);
  await x.owner.close();
});

test("read_evidence pages the whole of a text the owner was sent cut, and of no one else's", async (t) => {
  const x = fixture(t);
  const dataRoot = join(x.agentDir, "pelegate");
  const store = new FileEvidenceStore({
    root: join(dataRoot, "evidence"),
    settings: () => x.settings,
    clock: x.clock,
    ids: new FakeIds(),
  });
  const keep = (sessionId: string, text: string) => {
    const queue = openOwnerWakeQueue(dataRoot, ownerWakeKey({ sessionId }));
    return /ref "([0-9a-f-]{36})"/.exec(
      keepWholeText(store, queue.directory, {
        now: () => x.clock.now(),
        retentionMs: x.settings.mailbox.retentionMs,
      })(text),
    )![1]!;
  };
  // One line over several pages, then more lines.
  const whole = `${"y".repeat(50_000)}\n${"z\n".repeat(300)}THE END`;
  const ref = keep(SESSION, whole);
  let read = "";
  let next: { offset?: number; byteOffset?: number } = {};
  for (;;) {
    const reply = text(await x.call("read_evidence", { ref, ...next }));
    assert.ok(reply.length < 40_000, "a page fits a tool result");
    read += /<pelegate [^>]*>\n[^\n]*\n([\s\S]*)\n<\/pelegate>/.exec(reply)![1]!;
    const more = /offset (\d+), byteOffset (\d+) to continue/.exec(reply);
    if (!more) break;
    next = { offset: Number(more[1]), byteOffset: Number(more[2]) };
  }
  assert.equal(read, whole);

  const theirs = keep("another-session", "not yours");
  const refused = await x.call("read_evidence", { ref: theirs });
  assert.equal(refused.isError, true);
  assert.doesNotMatch(text(refused), /not yours/);

  rmSync(join(dataRoot, "evidence", ref), { recursive: true });
  const gone = await x.call("read_evidence", { ref });
  assert.equal(gone.isError, true);
  assert.match(text(gone), /sent cut.*cleanup removed it.*mailbox\.retentionMs/s);
});
