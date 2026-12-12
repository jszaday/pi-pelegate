import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FakeFreehandWeb } from "../../test/support/fake-freehand-web.ts";
import { FakeHc } from "../../test/support/fake-hc.ts";
import { FakeIds } from "../../test/support/fake-ids.ts";
import { CapturingLogger } from "../../test/support/service-harness.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { createNodeClock } from "../adapters/node-clock.ts";
import type { FreehandServer } from "../adapters/freehand-owner-server.ts";
import type { ServedTool, ToolServerOptions } from "../ports/tool-server.ts";
import {
  freehandProcessEnv,
  runFreehandOwner,
  type FreehandOwnerArgs,
  type FreehandOwnerDeps,
  type OwnerSignal,
} from "./freehand-owner-main.ts";

const TOOL_TOKEN = "tool-token-abcdef";
const noArgs: FreehandOwnerArgs = {
  trust: true,
  writeInstructions: false,
  removeInstructions: false,
};

/** Waits (real time, short) until `cond` holds. */
async function until(cond: () => boolean, what: string, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function world(
  t: TestContext,
  options: {
    args?: Partial<FreehandOwnerArgs>;
    interactive?: boolean;
    answers?: string[];
    env?: Record<string, string>;
    web?: FakeFreehandWeb;
    root?: string;
    startServer?: NonNullable<FreehandOwnerDeps["startServer"]>;
    startToolServer?: FreehandOwnerDeps["startToolServer"];
    freehandHome?: string;
    terminalId?: string;
  } = {},
) {
  const root = options.root ?? mkdtempSync(join(tmpdir(), "pelegate-fh-owner-"));
  if (options.root === undefined) t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = {
    dataRoot: join(root, "data"),
    agentDir: join(root, "agent"),
    cwd: join(root, "work"),
    freehandHome: options.freehandHome ?? join(root, "fhhome"),
  };
  for (const d of [dirs.agentDir, dirs.cwd]) mkdirSync(d, { recursive: true });
  const web = options.web ?? (await new FakeFreehandWeb().start());
  if (options.web === undefined) t.after(() => web.stop());
  const log: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const spawns: Parameters<NonNullable<FreehandOwnerDeps["startServer"]>>[0][] = [];
  const toolOptions: ToolServerOptions[] = [];
  const answers = [...(options.answers ?? [])];
  const asked: string[] = [];
  const typed: string[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  async function* lines() {
    for (;;) {
      while (typed.length > 0) yield typed.shift()!;
      if (ended) return;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  const handlers = new Map<OwnerSignal, Set<() => void>>();
  let crash!: (code: number) => void;
  const server: FreehandServer = {
    address: { origin: web.origin, token: web.token },
    pid: 1,
    exited: new Promise((resolve) => {
      crash = (code) => {
        stopped = true;
        resolve({ code, signal: null, stderrTail: "boom: it fell over" });
      };
    }),
    hasExited: () => stopped,
    stop: async () => {
      log.push("server stop");
      stopped = true;
    },
  };
  let stopped = false;
  const deps: FreehandOwnerDeps = {
    args: { ...noArgs, ...options.args },
    env: { PATH: "/usr/bin", ...options.env },
    freehandHome: dirs.freehandHome,
    cwd: dirs.cwd,
    agentDir: dirs.agentDir,
    dataRoot: dirs.dataRoot,
    clock: createNodeClock(),
    ids: new FakeIds(),
    logger: new CapturingLogger(),
    settings: settingsWith({
      launch: {
        freehandCommand: "/opt/freehand/bin/freehand",
        freehandOwnerRetryMinMs: 20,
        freehandOwnerRetryMaxMs: 40,
        freehandOwnerRequestTimeoutMs: 2000,
        freehandOwnerStartTimeoutMs: 2000,
      },
    }),
    hc: new FakeHc({ now: () => Date.now(), coreId: "core-1" }),
    ...(options.terminalId === undefined ? {} : { terminalId: options.terminalId }),
    peerName: "freehand-test",
    pelegateVersion: "0.0.0-test",
    bundledAgentsDir: join(import.meta.dirname, "..", "definitions", "agents"),
    nodePath: process.execPath,
    nodeArgs: ["--no-warnings"],
    mainPath: "/opt/pelegate/src/cli/main.ts",
    claudeMainPath: "/opt/pelegate/src/cli/main.ts",
    host: {
      resolveCommand: async () => undefined,
      pathKind: async () => "missing",
    },
    startToolServer:
      options.startToolServer ??
      (async (o) => {
        toolOptions.push(o);
        return {
          socketPath: join(root, "tool.sock"),
          env: { PELEGATE_TOOL_SOCKET: join(root, "tool.sock"), PELEGATE_TOOL_TOKEN: TOOL_TOKEN },
          close: async () => {
            log.push("tools close");
          },
        };
      }),
    startServer:
      options.startServer ??
      (async (input) => {
        spawns.push(input);
        log.push("server start");
        return server;
      }),
    io: {
      out: (text) => out.push(text),
      err: (text) => err.push(text),
      ask: async (question) => {
        asked.push(question);
        return answers.shift();
      },
      lines,
      interactive: options.interactive ?? true,
    },
    signals: {
      on: (signal, fn) =>
        void (handlers.get(signal) ?? handlers.set(signal, new Set()).get(signal)!).add(fn),
      off: (signal, fn) => void handlers.get(signal)?.delete(fn),
    },
  };
  const run = () => runFreehandOwner(deps);
  return {
    root,
    ...dirs,
    web,
    deps,
    log,
    out,
    err,
    spawns,
    toolOptions,
    asked,
    handlers,
    crash: (code = 1) => crash(code),
    type: (line: string) => {
      typed.push(line);
      wake?.();
    },
    eof: () => {
      ended = true;
      wake?.();
    },
    fire: (signal: OwnerSignal) => [...(handlers.get(signal) ?? [])].forEach((fn) => fn()),
    run,
    everything: () => [...out, ...err].join("\n"),
    ready: () => out.some((o) => o.includes("session ready")),
  };
}

test("start, use and quit: a session is created, the owner tools are served under the owner id, /quit stops the parts in order and exits 0", async (t) => {
  const w = await world(t);
  const done = w.run();
  await until(w.ready, "the ready line");
  assert.equal(w.web.sessionsCreated.length, 1);
  assert.equal(w.toolOptions.length, 1);
  assert.match(w.toolOptions[0]!.sessionId, /^fho-/);
  const names = w.toolOptions[0]!.tools.map((tool: ServedTool) => tool.name);
  for (const name of [
    "delegate_agent",
    "list_agents",
    "steer_agent",
    "stop_agent",
    "read_evidence",
  ])
    assert.ok(names.includes(name), name);
  w.web.known.add("sess-1");
  w.type("hello model");
  await until(() => w.web.messages.length === 1, "the typed message");
  assert.equal(w.web.messages[0]!.text, "hello model");
  assert.equal(w.web.messages[0]!.mode, "steer");
  w.type("/quit");
  assert.equal(await done, 0);
  assert.deepEqual(w.log, ["server start", "tools close", "server stop"]);
  assert.equal(
    [...w.handlers.values()].reduce((n, set) => n + set.size, 0),
    0,
    "signal listeners are removed",
  );
});

test("the token and the server address are never printed, in any output, argv or file the launcher wrote", async (t) => {
  const w = await world(t, { terminalId: undefined });
  const done = w.run();
  await until(w.ready, "ready");
  w.web.messageScript = [500];
  w.type("hi");
  w.type("again");
  w.eof();
  await done;
  const all = w.everything();
  for (const secret of [w.web.token, w.web.origin, `127.0.0.1:${w.web.port}`, TOOL_TOKEN])
    assert.ok(!all.includes(secret), `output contains ${secret.slice(0, 6)}...`);
  assert.ok(!JSON.stringify(w.spawns).includes(w.web.token));
  for (const file of [join(w.dataRoot, "freehand-owner")]) {
    const found = (dir: string): string[] =>
      walk(dir).filter((f) => readFileSync(f, "utf8").includes(w.web.token));
    assert.deepEqual(found(file), []);
  }
});

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else out.push(path);
  }
  return out;
}

test("FreeHand's environment is built explicitly: agent dir and data dir set, hc and pelegate variables dropped, shim first on PATH, tool socket passed", async (t) => {
  const w = await world(t, {
    env: {
      PATH: "/usr/bin",
      PI_CODING_AGENT_DIR: "/home/someone/.pi/agent",
      PELEGATE_DATA_DIR: "/elsewhere",
      PELEGATE_SECRET: "x",
      HC_TERMINAL_ID: "t9",
      HC_TERMINAL_SOCKET: "/run/hc.sock",
      OPENAI_API_KEY: "sk-keep",
      UNRELATED: "no",
    },
  });
  const done = w.run();
  await until(w.ready, "ready");
  w.eof();
  await done;
  const spawn = w.spawns[0]!;
  assert.equal(spawn.command, "/opt/freehand/bin/freehand");
  assert.deepEqual(spawn.args, ["web", "--json", "--no-open"]);
  assert.equal(spawn.cwd, w.cwd);
  assert.equal(spawn.env.PI_CODING_AGENT_DIR, w.agentDir, "never the inherited real agent dir");
  assert.equal(spawn.env.PELEGATE_DATA_DIR, w.dataRoot);
  assert.equal(spawn.env.FREEHAND_HOME, w.freehandHome);
  assert.equal(spawn.env.PELEGATE_TOOL_TOKEN, TOOL_TOKEN);
  assert.equal(spawn.env.PELEGATE_SECRET, undefined);
  assert.equal(spawn.env.HC_TERMINAL_ID, undefined);
  assert.equal(spawn.env.HC_TERMINAL_SOCKET, undefined);
  assert.equal(spawn.env.UNRELATED, undefined);
  assert.equal(
    spawn.env.OPENAI_API_KEY,
    "sk-keep",
    "provider keys follow launch.envPassthrough like a child's",
  );
  const shim = spawn.env.PATH!.split(":")[0]!;
  assert.ok(
    existsSync(join(shim, "pelegate")),
    "a `pelegate` command exists in the first PATH entry",
  );
  assert.ok(spawn.env.PATH!.endsWith(":/usr/bin"));
});

test("freehandProcessEnv overrides an inherited agent dir, and a negative control shows the inheritance it prevents", () => {
  const base = {
    env: { PATH: "/bin", PI_CODING_AGENT_DIR: "/real/agent", PI_X: "1" },
    passthrough: ["PI_*"],
    freehandHome: "/fh",
    agentDir: "/private/agent",
    dataRoot: "/private/data",
    toolEnv: { PELEGATE_TOOL_SOCKET: "/s" },
    shimDir: "/shim",
  };
  const env = freehandProcessEnv(base);
  assert.equal(env.PI_CODING_AGENT_DIR, "/private/agent");
  assert.equal(env.PI_X, "1");
  assert.equal(env.PATH, "/shim:/bin");
  // without the explicit override the passthrough alone would carry the real directory
  assert.equal(
    Object.entries(base.env).find(([k]) => k === "PI_CODING_AGENT_DIR")?.[1],
    "/real/agent",
  );
  assert.equal(freehandProcessEnv({ ...base, env: {} }).PATH, "/shim");
});

test("trust: asked (default no), yes, --trust, and no terminal", async (t) => {
  for (const [answers, args, interactive, expected, asks] of [
    [[""], {}, true, false, 1],
    [["y"], {}, true, true, 1],
    [["No"], {}, true, false, 1],
    [[], { trust: true }, true, true, 0],
    [[], { trust: false }, false, false, 0],
  ] as const) {
    const w = await world(t, {
      args: { trust: false, ...args },
      answers: [...answers],
      interactive,
    });
    w.web.trust = null;
    const done = w.run();
    await until(w.ready, "ready");
    w.eof();
    assert.equal(await done, 0);
    assert.deepEqual(
      w.web.trustCalls,
      [{ cwd: w.cwd, trusted: expected }],
      JSON.stringify(answers),
    );
    assert.equal(w.asked.length, asks);
    if (!expected) assert.match(w.everything(), /untrusted|treated as untrusted/);
  }
});

test("a trust route failure stops the launcher with the cause and the action, and cleans up", async (t) => {
  const w = await world(t, { args: { trust: true } });
  w.web.trust = null;
  w.web.trustStatus = 500;
  assert.equal(await w.run(), 64);
  assert.match(w.err.join("\n"), /recording the trust answer failed with HTTP 500.*Action:/s);
  assert.deepEqual(w.log, ["server start", "tools close", "server stop"]);
});

test("a session create failure names the cause and the action and stops the server and the tool server", async (t) => {
  const w = await world(t);
  w.web.createStatus = 500;
  assert.equal(await w.run(), 64);
  assert.match(w.err.join("\n"), /creating the session failed with HTTP 500.*Action:/s);
  assert.deepEqual(w.log, ["server start", "tools close", "server stop"]);
});

test("a rejected token (403) at session creation is reported with the restart action", async (t) => {
  const w = await world(t);
  const startServer = w.deps.startServer!;
  w.deps.startServer = async (input) => {
    const s = await startServer(input);
    return { ...s, address: { origin: s.address.origin, token: "WRONG" } };
  };
  assert.equal(await runFreehandOwner(w.deps), 64);
  assert.match(w.err.join("\n"), /rejected pelegate's token.*Action: restart/s);
  assert.ok(!w.everything().includes("WRONG"));
});

test("a non-loopback address is refused before anything is sent", async (t) => {
  const w = await world(t);
  w.deps.startServer = async () => ({
    address: { origin: "http://10.9.8.7:80", token: "T" },
    pid: 1,
    exited: new Promise(() => undefined),
    hasExited: () => false,
    stop: async () => {
      w.log.push("server stop");
    },
  });
  assert.equal(await runFreehandOwner(w.deps), 64);
  assert.match(w.err.join("\n"), /not a loopback address.*Action:/s);
  assert.equal(w.web.sessionsCreated.length, 0);
  assert.ok(w.log.includes("server stop"));
});

test("FreeHand failing to start is reported with its cause and the tool server is closed", async (t) => {
  const w = await world(t, {
    startServer: async () => {
      throw new Error(
        'FreeHand could not be started: "x" was not found. Action: install FreeHand, or set launch.freehandCommand to its absolute path.',
      );
    },
  });
  assert.equal(await w.run(), 64);
  assert.match(w.err.join("\n"), /pelegate freehand: FreeHand could not be started.*Action:/s);
  assert.deepEqual(w.log, ["tools close"]);
});

test("a tool server that cannot start stops the launcher before FreeHand starts, with the action", async (t) => {
  const w = await world(t, {
    startToolServer: async () => {
      throw new Error("EADDRINUSE");
    },
  });
  assert.equal(await w.run(), 64);
  assert.match(w.err.join("\n"), /owner tools cannot be served.*EADDRINUSE.*Action:/s);
  assert.deepEqual(w.log, [], "FreeHand was never started");
});

test("a data root problem stops the launcher before anything starts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pelegate-fh-owner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "data"), "a file where the data root should be");
  const w = await world(t, { root });
  assert.equal(await w.run(), 64);
  assert.match(w.err.join("\n"), /cannot use its FreeHand owner state.*Action:/s);
  assert.deepEqual(w.log, []);
});

test("a restart is the same owner and resumes the same FreeHand session; a vanished session starts a new one and says so", async (t) => {
  const first = await world(t);
  let done = first.run();
  await until(first.ready, "ready");
  first.eof();
  await done;
  const owner1 = first.toolOptions[0]!.sessionId;
  const second = await world(t, { root: first.root, web: first.web });
  done = second.run();
  await until(second.ready, "ready again");
  second.eof();
  await done;
  assert.equal(second.toolOptions[0]!.sessionId, owner1, "same owner id after a restart");
  assert.equal(first.web.sessionsCreated.length, 1, "the saved session was resumed, not recreated");
  first.web.known.clear();
  const third = await world(t, { root: first.root, web: first.web });
  done = third.run();
  await until(third.ready, "ready a third time");
  third.eof();
  await done;
  assert.equal(third.toolOptions[0]!.sessionId, owner1);
  assert.equal(first.web.sessionsCreated.length, 2);
  assert.match(third.err.join("\n"), /no longer exists; starting a new one/);
});

test("FreeHand's server ending is reported once, with no restart, the cause tail and the action; exit 2 and cleanup", async (t) => {
  const w = await world(t);
  const done = w.run();
  await until(w.ready, "ready");
  w.crash(7);
  assert.equal(await done, 2);
  const text = w.err.join("\n");
  assert.match(
    text,
    /server ended unexpectedly \(exit code 7\): boom: it fell over\. pelegate does not restart it\. Action: start `pelegate freehand` again/,
  );
  assert.equal(w.err.filter((e) => /ended unexpectedly/.test(e)).length, 1);
  assert.ok(w.log.includes("tools close"));
});

test("a dropped event stream reconnects and says so; the launcher keeps running", async (t) => {
  const w = await world(t);
  const done = w.run();
  await until(() => w.ready() && w.web.streams === 1, "the event stream");
  w.web.dropStreams();
  await until(
    () => w.out.some((o) => o.includes("connection to FreeHand's server was lost")),
    "the loss note",
  );
  await until(
    () => w.out.some((o) => o.includes("[reconnected to FreeHand]")),
    "the reconnect note",
  );
  w.web.emit({ type: "text", delta: "back", seq: 1 });
  await until(() => w.out.some((o) => o.includes("back")), "an event after the reconnect");
  w.eof();
  assert.equal(await done, 0);
});

test("a rejected token on the event stream stops the launcher with exit 2 and the action", async (t) => {
  const w = await world(t);
  const done = w.run();
  await until(() => w.ready() && w.web.streams === 1, "the event stream");
  w.web.eventsStatus = 403;
  w.web.dropStreams();
  assert.equal(await done, 2);
  assert.match(w.err.join("\n"), /rejected pelegate's token.*Action: restart/s);
});

test("Ctrl-C interrupts the running turn, a second Ctrl-C exits; SIGTERM and SIGHUP exit", async (t) => {
  const w = await world(t);
  let done = w.run();
  await until(w.ready, "ready");
  w.fire("SIGINT");
  await until(() => w.web.interrupts.length === 1, "the interrupt");
  assert.match(w.out.join(""), /press Ctrl-C again/);
  w.fire("SIGINT");
  assert.equal(await done, 0);
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    const again = await world(t);
    done = again.run();
    await until(again.ready, "ready");
    again.fire(signal);
    assert.equal(await done, 0, signal);
    assert.deepEqual(again.web.interrupts, []);
  }
});

test("typing while the model is mid-turn says the message is queued; a refused message says it was not sent, with the action", async (t) => {
  const w = await world(t);
  const done = w.run();
  await until(w.ready, "ready");
  w.web.busy = true;
  w.type("one");
  await until(
    () => w.out.some((o) => o.includes("queued: the model is mid-turn")),
    "the queued note",
  );
  w.web.messageScript = [409];
  w.type("two");
  await until(() => w.err.some((e) => e.includes("your message was not sent")), "the failure note");
  assert.match(w.err.join("\n"), /busy in another FreeHand window.*Action: type it again/s);
  w.eof();
  assert.equal(await done, 0);
});

test("--agents-md writes the block and then runs; --no-agents-md removes it and exits without starting anything", async (t) => {
  const w = await world(t, { args: { writeInstructions: true } });
  const done = w.run();
  await until(w.ready, "ready");
  assert.match(readFileSync(join(w.freehandHome, "AGENTS.md"), "utf8"), /pelegate:begin/);
  w.eof();
  await done;
  const gone = await world(t, {
    args: { removeInstructions: true },
    root: w.root,
    freehandHome: w.freehandHome,
  });
  assert.equal(await gone.run(), 0);
  assert.doesNotMatch(readFileSync(join(w.freehandHome, "AGENTS.md"), "utf8"), /pelegate:begin/);
  assert.deepEqual(gone.log, []);
  assert.match(gone.err.join("\n"), /removed the pelegate block/);
});

test("an instructions write failure stops with the cause and the action before anything starts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pelegate-fh-owner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "afile"), "x");
  const w = await world(t, {
    root,
    freehandHome: join(root, "afile", "home"),
    args: { writeInstructions: true },
  });
  assert.equal(await w.run(), 64);
  assert.match(w.err.join("\n"), /cannot (read|write).*Action:/s);
  assert.deepEqual(w.log, []);
});

test("outside hc the launcher says that delegating and peers need a terminal", async (t) => {
  const w = await world(t);
  const done = w.run();
  await until(w.ready, "ready");
  w.eof();
  await done;
  assert.match(
    w.err.join("\n"),
    /not inside herdr-core.*Action: run `pelegate freehand` in an hc terminal/s,
  );
});
