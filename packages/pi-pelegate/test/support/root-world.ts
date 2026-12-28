// The composition roots, run in one process: an owner root and any number of child roots, each on
// its own FakePiHost, all over one FakeHc, one FakeClock and one temp agent dir (the shared data
// root). The process spawn is faked: when a root calls `terminal.run` for a pelegate child, the
// world installs a root on a new FakePiHost with the env from the run params (plus the HC_TERMINAL_*
// variables hc gives its children) and emits its `session_start` on the next macrotask, as pi does
// after hc returned. Each child's ChildSession is a scripted one the test drives through `script`.
//
//   const world = rootWorld(t);
//   world.script = (child, text) => child.reply(`echo ${text}`);
//   const owner = await world.startOwner();
//   await world.drive(owner.pi.callTool("delegate_agent", { definition: "poet", task: "go" }));
//   await world.until(() => owner.pi.messageTexts().some((m) => m.includes("echo")));

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { BUNDLED_AGENTS_DIR } from "@jszaday/pelegate/definitions/bundled";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeEndpointFs } from "@jszaday/pelegate/adapters/host";
import { install } from "../../src/index.ts";
import type {
  HcBackend,
  HcInterruptParams,
  HcLabels,
  HcListParams,
  HcReadParams,
  HcRunParams,
  HcStreamItem,
  HcSubscribeFilter,
  HcSubscription,
  HcTerminal,
  TerminalId,
} from "@jszaday/pelegate/ports/hc";
import type { Env } from "@jszaday/pelegate/ports/runtime";
import type { ChildRootDeps, ChildSessionHandle } from "../../src/runtime/child-root.ts";
import type { PiChildSessionOptions } from "../../src/adapters/pi-child-session.ts";
import { FakeClock } from "@jszaday/pelegate/testing/fake-clock";
import { FakeHc } from "@jszaday/pelegate/testing/fake-hc";
import { FakePiHost } from "./fake-pi.ts";
import { LifecycleChildSession } from "@jszaday/pelegate/testing/lifecycle-world";
import { CapturingLogger } from "@jszaday/pelegate/testing/service-harness";

export const PI_PATH = "/opt/pi/bin/pi";
export const VERSION = "0.0.0-root-test";

type Cleanup = { after(fn: () => unknown): void };

/** One root's hc connection over the shared fake: closing it closes only its own subscriptions. */
export class HcView implements HcBackend {
  readonly #hc: FakeHc;
  readonly #subs = new Set<HcSubscription>();
  closed = false;
  constructor(hc: FakeHc) {
    this.#hc = hc;
  }
  get openSubscriptions(): number {
    return this.#subs.size;
  }
  hello(signal?: AbortSignal) {
    return this.#hc.hello(signal);
  }
  serverStatus(signal?: AbortSignal) {
    return this.#hc.serverStatus(signal);
  }
  run(params: HcRunParams, signal?: AbortSignal) {
    return this.#hc.run(params, signal);
  }
  get(terminal: TerminalId, signal?: AbortSignal) {
    return this.#hc.get(terminal, signal);
  }
  list(params: HcListParams, signal?: AbortSignal) {
    return this.#hc.list(params, signal);
  }
  kill(terminal: TerminalId, signal?: AbortSignal) {
    return this.#hc.kill(terminal, signal);
  }
  rm(terminal: TerminalId, signal?: AbortSignal) {
    return this.#hc.rm(terminal, signal);
  }
  label(terminal: TerminalId, labels: HcLabels, signal?: AbortSignal) {
    return this.#hc.label(terminal, labels, signal);
  }
  read(terminal: TerminalId, params: HcReadParams, signal?: AbortSignal) {
    return this.#hc.read(terminal, params, signal);
  }
  interrupt(terminal: TerminalId, params: HcInterruptParams, signal?: AbortSignal) {
    return this.#hc.interrupt(terminal, params, signal);
  }
  subscribe(filter: HcSubscribeFilter, onItem: (item: HcStreamItem) => void): HcSubscription {
    const inner = this.#hc.subscribe(filter, onItem);
    const sub: HcSubscription = {
      close: () => {
        inner.close();
        this.#subs.delete(sub);
      },
    };
    this.#subs.add(sub);
    return sub;
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const sub of Array.from(this.#subs)) sub.close(); // a copy: close() mutates the set
  }
}

/** A child's pi session: hc status as pi reports it, plus the test's script on every injection. */
export class ScriptedPiSession extends LifecycleChildSession implements ChildSessionHandle {
  disposed = false;
  readonly #onInject: (text: string) => void;
  constructor(
    hc: FakeHc,
    terminal: TerminalId,
    id: string,
    file: string,
    onInject: (text: string) => void,
  ) {
    super(hc, terminal, id, file);
    this.#onInject = onInject;
    // The model the fake pi context reports, so the launch's --model assertion (D5) holds.
    this.modelInfo = { id: "test/model" };
  }
  override sendUserMessage(text: string, mode: "prompt" | "steer"): void {
    super.sendUserMessage(text, mode);
    this.#onInject(text);
  }
  dispose(): void {
    this.disposed = true;
  }
}

export interface RootProcess {
  role: "owner" | "child";
  pi: FakePiHost;
  env: Env;
  argv: readonly string[];
  sessionId: string;
  terminal: TerminalId;
  label?: string;
  depth: number;
  session?: ScriptedPiSession;
  /** The options each child session adapter was built with, in order (#367). */
  sessionOptions: PiChildSessionOptions[];
  /** hc connections this process opened (one per session_start). */
  views: HcView[];
  logger: CapturingLogger;
  /** Settle the current run with `text`, as pi does when the model answers. */
  reply(text: string): void;
}

export class RootWorld {
  readonly dir: string;
  readonly agentDir: string;
  readonly workDir: string;
  readonly socket: string;
  readonly clock = new FakeClock(1700000000000);
  readonly hc: FakeHc;
  readonly processes: RootProcess[] = [];
  /** What a child does when a message is injected into its session (a request or a steer). */
  script: (child: RootProcess, text: string) => void | Promise<void> = () => undefined;
  /** Builds each hc connection; a test may return a subclass that misbehaves. */
  makeView: (hc: FakeHc) => HcView = (hc) => new HcView(hc);
  /** Whether pi trusts the project (`workDir`) in every process installed from now on. */
  projectTrusted = false;
  /** Children run the root's own session adapter (PiChildSession), driven by pi events, not `script`. */
  productionSessions = false;
  /** Runs before each process's first session_start (for example to break its pi UI). */
  beforeStart: (process: RootProcess) => void = () => undefined;
  /** What a process does when a notice reaches it (pi would start a turn). */
  onNotice: (process: RootProcess, content: string) => void | Promise<void> = () => undefined;
  #ids = 0;
  readonly #failures: unknown[] = [];

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), "pelegate-root-"));
    this.agentDir = join(this.dir, "agent");
    this.workDir = join(this.dir, "work");
    this.socket = join(this.dir, "hc.sock");
    mkdirSync(this.agentDir, { recursive: true });
    mkdirSync(this.workDir, { recursive: true });
    this.hc = new FakeHc({
      now: () => this.clock.now(),
      coreId: "core-1",
      programFor: (argv) => (argv.includes(PI_PATH) ? "pi" : "plain"),
    });
    const realRun = this.hc.run.bind(this.hc);
    this.hc.run = async (params, signal) => {
      const terminal = await realRun(params, signal);
      if (params.env.PELEGATE_MAILBOX !== undefined) this.#spawn(terminal, params);
      return terminal;
    };
  }

  /** Writes `<agentDir>/settings.json` with `{ pelegate: settings }`. */
  writeSettings(settings: Record<string, unknown>): void {
    writeFileSync(join(this.agentDir, "settings.json"), JSON.stringify({ pelegate: settings }));
  }

  /** Writes a definition `<name>.md`, global (`<agentDir>/pelegate/agents`) unless `dir` is given. */
  writeDefinition(
    name: string,
    frontmatter: Record<string, unknown>,
    body = "",
    dir = join(this.agentDir, "pelegate", "agents"),
  ): void {
    mkdirSync(dir, { recursive: true });
    const lines = Object.entries({ name, description: `${name} agent`, ...frontmatter }).map(
      ([k, v]) => `${k}: ${JSON.stringify(v)}`,
    );
    writeFileSync(join(dir, `${name}.md`), `---\n${lines.join("\n")}\n---\n${body}\n`);
  }

  deps(env: Env, argv: readonly string[], logger: CapturingLogger, views: HcView[]): ChildRootDeps {
    return {
      env,
      clock: this.clock,
      ids: { uuid: () => this.#uuid() },
      logger,
      pelegateVersion: VERSION,
      extensionPath: "/opt/pelegate/src/index.ts",
      claudeMainPath: "/opt/pelegate/src/cli/main.ts",
      bundledAgentsDir: BUNDLED_AGENTS_DIR,
      uid: process.getuid?.() ?? 0,
      platform: process.platform,
      agentDir: () => this.agentDir,
      endpointFs: nodeEndpointFs,
      hcClient: () => {
        const view = this.makeView(this.hc);
        views.push(view);
        return view;
      },
      host: {
        resolveCommand: async (command) => (command === "pi" ? PI_PATH : undefined),
        pathKind: async (path) => (existsSync(path) ? "directory" : "missing"),
        runCommand: async () => ({ ok: true, stdout: "[]" }),
        readClaudeSettings: async () => ({ ok: true, files: [] }),
      },
      argv,
    };
  }

  #uuid(): string {
    this.#ids += 1;
    const n = this.#ids.toString(16).padStart(12, "0");
    return `00000000-0000-4000-8000-${n}`;
  }

  /** Builds the owner process on an hc terminal of its own and runs its session_start. */
  async startOwner(): Promise<RootProcess> {
    const own = await this.hc.run({
      argv: ["owner-shell"],
      cwd: this.workDir,
      env: {},
      labels: {},
      outlive_parent: true,
      no_notify: true,
    });
    const env: Env = Object.freeze({
      PATH: "/usr/bin",
      HC_TERMINAL_SOCKET: this.socket,
      HC_TERMINAL_ID: own.address,
    });
    const owner = this.#process("owner", env, [], own.address, "owner-session", 0);
    this.beforeStart(owner);
    await owner.pi.start();
    await this.settle();
    return owner;
  }

  #process(
    role: "owner" | "child",
    env: Env,
    argv: readonly string[],
    terminal: TerminalId,
    sessionId: string,
    depth: number,
    label?: string,
    sessionManager?: object,
  ): RootProcess {
    const sessionFile = join(this.agentDir, "sessions", `${sessionId}.jsonl`);
    const pi = new FakePiHost({
      sessionId,
      sessionFile,
      cwd: this.workDir,
      // As pi does: `--approve` and `--no-approve` decide before any saved or session answer.
      trusted:
        argv.includes("--approve") || (!argv.includes("--no-approve") && this.projectTrusted),
      ...(sessionManager ? { sessionManager } : {}),
    });
    const logger = new CapturingLogger();
    const views: HcView[] = [];
    const proc: RootProcess = {
      role,
      pi,
      env,
      argv,
      sessionId,
      terminal,
      depth,
      views,
      logger,
      sessionOptions: [],
      ...(label !== undefined ? { label } : {}),
      reply: (text) => {
        pi.idle = true;
        proc.session?.settle({ aborted: false, finalText: text });
      },
    };
    pi.onMessage = (message) => {
      if (message.options?.triggerTurn === false) return;
      const content = typeof message.content === "string" ? message.content : "";
      setImmediate(() => this.#run(() => this.onNotice(proc, content)));
    };
    const deps = this.deps(env, argv, logger, views);
    if (role === "child" && !this.productionSessions)
      deps.childSession = (_pi, options) => {
        proc.sessionOptions.push(options);
        proc.session = new ScriptedPiSession(this.hc, terminal, sessionId, sessionFile, (text) => {
          pi.idle = false;
          setImmediate(() => this.#run(() => this.script(proc, text)));
        });
        return proc.session;
      };
    const chosen = install(pi, deps);
    if (chosen !== role) throw new Error(`root world: expected the ${role} root, got ${chosen}`);
    this.processes.push(proc);
    return proc;
  }

  /**
   * /reload as pi does it: session_shutdown on the old runtime, then a new runtime (a new pi
   * object and a new factory call) and its session_start. Returns the new process.
   */
  async reload(old: RootProcess): Promise<RootProcess> {
    await old.pi.shutdown("reload");
    const next = this.#process(
      old.role,
      old.env,
      old.argv,
      old.terminal,
      old.sessionId,
      old.depth,
      old.label,
      old.pi.sessionManager,
    );
    await next.pi.start("reload");
    await this.settle();
    return next;
  }

  #spawn(terminal: HcTerminal, params: HcRunParams): void {
    const at = params.argv.indexOf("--session-id");
    if (at < 0) throw new Error("root world: only fresh launches are simulated");
    const sessionId = params.argv[at + 1]!;
    const env: Env = Object.freeze({
      ...params.env,
      HC_TERMINAL_SOCKET: this.socket,
      HC_TERMINAL_ID: terminal.address,
    });
    const proc = this.#process(
      "child",
      env,
      params.argv,
      terminal.address,
      sessionId,
      Number(env.PELEGATE_DEPTH),
      env.PELEGATE_LABEL,
    );
    setImmediate(() =>
      this.#run(() => {
        this.beforeStart(proc);
        return proc.pi.start();
      }),
    );
  }

  #run(fn: () => unknown): void {
    try {
      const result = fn();
      if (result instanceof Promise) result.catch((error: unknown) => this.#failures.push(error));
    } catch (error) {
      this.#failures.push(error);
    }
  }

  /** Errors thrown by scripts and spawned starts; a test asserts this stays empty. */
  get failures(): unknown[] {
    return [...this.#failures];
  }

  child(label: string): RootProcess {
    const found = [...this.processes].reverse().find((p) => p.label === label);
    if (!found) throw new Error(`root world: no child ${label}`);
    return found;
  }

  async settle(times = 6): Promise<void> {
    for (let i = 0; i < times; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  /** Advances the fake clock in small steps until `done()` holds; throws after `maxSteps`. */
  async until(done: () => boolean, maxSteps = 4000): Promise<void> {
    for (let step = 0; step < maxSteps; step++) {
      await this.settle();
      if (done()) return;
      this.clock.advance(this.stepMs);
    }
    throw new Error(`root world: condition not reached after ${maxSteps} steps`);
  }

  /** Awaits `promise` while driving the clock. */
  async drive<T>(promise: Promise<T>): Promise<T> {
    let done = false;
    let value: T | undefined;
    let error: unknown;
    let failed = false;
    promise.then(
      (v) => {
        done = true;
        value = v;
      },
      (e) => {
        done = true;
        failed = true;
        error = e;
      },
    );
    await this.until(() => done);
    if (failed) throw error;
    return value as T;
  }

  stepMs = 50;

  async shutdownAll(): Promise<void> {
    for (const p of [...this.processes].reverse()) await p.pi.shutdown();
  }

  cleanup(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export function rootWorld(t: Cleanup): RootWorld {
  const world = new RootWorld();
  t.after(async () => {
    await world.shutdownAll();
    world.cleanup();
  });
  return world;
}
