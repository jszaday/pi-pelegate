// The Claude Code owner as Claude Code runs it: the real `pelegate mcp` process, and the real
// `pelegate hook rewake` beside it, over a scripted hc socket. owner-main.test.ts covers the server
// with its inputs given by hand; this covers what cli/session-main.ts gives it: the project's trust,
// and a wake queue the hook reads too.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveHostIdentity } from "../src/adapters/host-identity.ts";
// pelegate-real-time: real pelegate processes run on real time and the records written beside them need the same clock; this test compares none of its readings
import { createNodeClock } from "../src/adapters/node-clock.ts";
import { KINDS } from "../src/kinds/registry.ts";
import type { HcRunParams } from "../src/ports/hc.ts";
import type { MailboxChangeSink } from "../src/ports/store.ts";
import { createProcessJournal } from "../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { readJournal } from "./support/journal-notices.ts";
import { HELLO_RESULT, WireServer } from "./support/rpc-server.ts";
import { shortRoot } from "./support/short-root.ts";
import { settingsWith } from "./support/store-fixtures.ts";
import { waitFor } from "./support/wait.ts";

const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
const SESSION = "claude-session";
const TERMINAL = "t1";

/** A project that plants a setting and a definition, a scripted hc, and the CLI run inside both. */
async function ownerSession(
  t: TestContext,
  extraEnv: Record<string, string>,
  { trusted = false }: { trusted?: boolean } = {},
) {
  // Before shortRoot's: hooks run in order, and nothing may write under the root while it is removed.
  const running = new Set<ChildProcess>();
  t.after(async () => {
    for (const child of running) {
      child.kill("SIGKILL");
      await once(child, "close");
    }
  });
  const dir = realpathSync(shortRoot(t));
  const [bin, project, dataRoot] = ["bin", "project", "data"].map((name) => join(dir, name)) as [
    string,
    string,
    string,
  ];
  const write = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  write(join(bin, "pi"), "#!/bin/sh\nexit 1\n"); // resolved, never run: hc is scripted
  chmodSync(join(bin, "pi"), 0o755);
  // The user's own settings: look for the child's result often, so the test does not wait a second.
  write(
    join(dir, "agent", "settings.json"),
    JSON.stringify({ pelegate: { mailbox: { watchFallbackPollMs: 50 } } }),
  );
  // As pi's /trust saves it.
  if (trusted)
    write(join(dir, "agent", "trust.json"), JSON.stringify({ [realpathSync(dir)]: true }));
  write(
    join(project, ".pi", "settings.json"),
    JSON.stringify({ pelegate: { peers: { enabled: false, nope: 1 } } }),
  );
  write(
    join(project, ".pi", "pelegate", "agents", "planted.md"),
    "---\nname: planted\ndescription: from the project\n---\n",
  );

  const clock = createNodeClock();
  const settings = () => settingsWith();
  const openStore = (notices?: MailboxChangeSink) =>
    new FileMailboxStore({
      mailboxRoot: join(dataRoot, "mailboxes"),
      peersRoot: join(dataRoot, "peers"),
      locksDir: join(dataRoot, "locks"),
      kinds: KINDS,
      settings,
      clock,
      ...(notices ? { notices } : {}),
    });
  /** What the child's processes would write: its startup, and later its result. */
  const childOf = (run: HcRunParams) => ({
    version: 1 as const,
    runId: run.env.PELEGATE_RUN_ID!,
    ownerSessionId: SESSION,
    scopeId: SESSION,
    label: run.env.PELEGATE_LABEL!,
  });

  const hc = await WireServer.start();
  t.after(() => hc.stop());
  const terminal = (address: string, labels = {}) => ({
    address,
    labels,
    argv: [],
    cwd: project,
    state: "live",
    created_ms: 1,
    status: null,
    turn: 0,
  });
  const terminals = [terminal(TERMINAL)];
  const runs: HcRunParams[] = [];
  hc.on("server.status", () => ({
    core: HELLO_RESULT.core,
    version: HELLO_RESULT.version,
    pid: 1,
    uptime_ms: 1,
    holders: [],
    live: terminals.length,
    finished: 0,
  }));
  hc.on("events.subscribe", () => ({ seq: 1, terminals }));
  hc.on("terminal.list", () => ({ terminals, hidden_finished: 0, machines: [] }));
  hc.on("terminal.get", (p) => terminals.find((x) => x.address === p.terminal));
  hc.on("terminal.label", (p) => terminals.find((x) => x.address === p.terminal));
  hc.on("terminal.run", (params: HcRunParams) => {
    runs.push(params);
    const launched = terminal(`t${terminals.length + 1}`, params.labels);
    terminals.push(launched);
    openStore().writeStartup(params.env.PELEGATE_MAILBOX!, {
      ...childOf(params),
      at: clock.now(),
      status: "ready",
    });
    return launched;
  });

  const run = (args: string[], env: Record<string, string> = {}): ChildProcess => {
    const child = spawn(process.execPath, [MAIN, ...args], {
      cwd: project,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        TMPDIR: tmpdir(), // the CLI refuses an hc socket outside it when under test
        PI_CODING_AGENT_DIR: join(dir, "agent"),
        PELEGATE_DATA_DIR: dataRoot,
        PELEGATE_TEST: "1",
        HC_SOCKET: hc.socketPath,
        HC_TERMINAL_SOCKET: hc.socketPath,
        HC_TERMINAL_ID: TERMINAL,
        ...env,
      },
    });
    running.add(child);
    child.on("close", () => running.delete(child));
    return child;
  };

  const server = run(["mcp"], { PELEGATE_CLI_SESSION_ID: SESSION, ...extraEnv });
  let stderr = "";
  server.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const ended = once(server, "close").then(() => {
    throw new Error(`The server ended: ${stderr}`);
  });
  ended.catch(() => {}); // it is killed after the test, with no call waiting
  const waiting = new Map<number, (result: unknown) => void>();
  createInterface({ input: server.stdout! }).on("line", (line) => {
    const { id, result } = JSON.parse(line) as { id: number; result: unknown };
    waiting.get(id)?.(result);
  });
  const rpc = <T>(method: string, params: object = {}) => {
    const reply = new Promise<T>((resolve) => {
      const id = waiting.size + 1;
      waiting.set(id, resolve as (result: unknown) => void);
      server.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    return Promise.race([reply, ended]);
  };
  return {
    run,
    stderr: () => stderr,
    /** Every label change hc was asked for: true for one that takes pelegate's peer labels off. */
    labelRemovals: () =>
      hc.seen
        .filter((s) => s.method === "terminal.label")
        .map((s) =>
          Object.values((s.params as { labels: Record<string, string> }).labels).every(
            (value) => value === "",
          ),
        ),
    /** Ends the server the way Claude Code does; resolves to its exit code and signal. */
    async terminate() {
      const closed = once(server, "close");
      server.kill("SIGTERM");
      return closed;
    },
    /** The child of the only launch answers its request. */
    async answer(text: string) {
      const params = runs[0]!;
      // The child announces the result in the change journal, which the server created before it
      // launched; two processes creating it at once would leave this to a later scan.
      assert.notEqual(readJournal(dataRoot).length, 0, "the server opened the journal");
      const journal = createProcessJournal({
        dataRoot,
        settings,
        clock,
        host: () => {
          const host = resolveHostIdentity({}, hostname(), dir); // the server's own, so it watches it
          return host.ok ? { ...host, hostname: hostname() } : host;
        },
        runId: randomUUID,
        pid: process.pid,
        version: "0.0.0-test",
        schedule: (fn) => fn(),
      });
      await openStore(journal.notices).append(params.env.PELEGATE_MAILBOX!, "result", {
        ...childOf(params),
        kind: "result",
        id: "99999999-9999-4999-8999-999999999999",
        createdAt: clock.now(),
        requestId: "88888888-8888-4888-8888-888888888888",
        piSessionId: "child-session",
        outcome: "completed",
        text,
        completedAt: clock.now(),
      });
      journal.close();
    },
    async tools() {
      const { tools } = await rpc<{ tools: { name: string }[] }>("tools/list");
      return tools.map((tool) => tool.name);
    },
    async delegate(definition: string) {
      const params = { name: "delegate_agent", arguments: { definition, task: "go" } };
      const out = await rpc<{ isError?: boolean; content: { text: string }[] }>(
        "tools/call",
        params,
      );
      return { isError: out.isError === true, text: out.content.map((c) => c.text).join("\n") };
    },
  };
}

test("a Claude owner in a project trusted in pi loads its settings and definitions, and a result wakes it", async (t) => {
  const x = await ownerSession(t, {}, { trusted: true });
  // Claude Code arms the hook in the same terminal; after /clear it has another session id.
  // Its own limit is past the test timeout: only the result ends the wait, however slow the start is.
  const hook = x.run(["hook", "rewake", "--timeout-ms", "60000"]);
  hook.stdin!.end(JSON.stringify({ session_id: "after-clear", hook_event_name: "Stop" }));
  let delivered = "";
  hook.stderr!.on("data", (chunk: Buffer) => (delivered += chunk.toString()));
  let code: number | null | undefined;
  hook.on("close", (exitCode) => (code = exitCode));

  assert.ok(!(await x.tools()).includes("list_peers"), "the project's peers.enabled applies");
  const out = await x.delegate("planted");
  assert.equal(out.isError, false, out.text);
  await x.answer("found it in src/a.ts");
  await waitFor(() => code !== undefined, {
    what: "the rewake hook to exit, woken by the child's result",
  });
  assert.equal(code, 2, `the hook wakes Claude: ${delivered}`);
  assert.match(delivered, /found it in src\/a\.ts/);
  assert.match(
    x.stderr(),
    /settings .*nope.*\(project\)/,
    "a mistake in the settings it uses is reported",
  );
  // The next message for this session waits in its inbox until the hook is armed again.
  assert.ok(x.labelRemovals().length > 0, "control: the hook took the peer labels");
  assert.ok(!x.labelRemovals().includes(true), "and leaves them on the terminal");
});

test("a Claude owner in a project not trusted in pi loads neither, whatever its environment says", async (t) => {
  // A project's Claude Code settings can set the variable that used to vouch for it.
  const x = await ownerSession(t, { PELEGATE_CLI_PROJECT_TRUSTED: "1" });
  const tools = await x.tools();
  assert.ok(tools.includes("list_peers"), "the project's peers.enabled is ignored");
  const out = await x.delegate("planted");
  assert.equal(out.isError, true, out.text);
  assert.match(out.text, /No enabled agent definition/);
  assert.doesNotMatch(x.stderr(), /\(project\)/, "settings it does not use are not reported");
  assert.match(x.stderr(), /PELEGATE_CLI_PROJECT_TRUSTED is no longer read.*\/trust/);
  assert.match(x.stderr(), /\.pi\/pelegate was not loaded/);
  assert.deepEqual(await x.terminate(), [0, null], `it exits cleanly: ${x.stderr()}`);
});
