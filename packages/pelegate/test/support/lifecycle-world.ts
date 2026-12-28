// Cross-service lifecycle world: the owner's services (Delegation, Messaging with its watcher and a
// CoalescingNotifier over a recording Notifier, StatusTracker, Recovery, Inspection) and, whenever
// the fake hc's `terminal.run` is called for a pelegate child, an in-process ChildRuntime built
// from the env of the run params (parsed by the real `parseChildIdentity`) over a scripted
// ChildSession. One shared real store on a temp dir, one FakeClock, no real sleeps, no real hc
// or pi. Every unit suite tests one service; this world runs them against each other.
//
//   const world = lifecycleWorld(t);
//   await world.startOwner();
//   const out = await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "go" }));
//   const child = world.child("scout");
//   await child.finish("done");
//   await world.flush();
//   world.seen();   // what the owner's model was shown, in order
//
// The child process is simulated in the same OS process: a child that "dies" (hc finished) has its
// runtime stopped, which releases its claim, as a real exit would.

import { definitionDelegationEnabled } from "../../src/definitions/agent-definitions.ts";
import { translateNeutral } from "../../src/definitions/neutral-definitions.ts";
import fs, { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { parseChildIdentity } from "../../src/adapters/env-reader.ts";
import type {
  AgentDefinition,
  DefinitionCatalog,
  DefinitionListing,
  LaunchPlan,
} from "../../src/ports/definitions.ts";
import type { HcRunParams, HcTerminal, TerminalId } from "../../src/ports/hc.ts";
import type { OwnerNotice, SelfIdentity, SettledInfo } from "../../src/ports/runtime.ts";
import type { ChildStartup, Outcome, ServiceError } from "../../src/ports/services.ts";
import type { SessionFileInfo, SessionReader, Transcript } from "../../src/ports/store.ts";
import type { Settings } from "../../src/settings/schema.ts";
import { ChildRuntime } from "../../src/services/child-runtime.ts";
import { Delegation, type DelegationDeps } from "../../src/services/delegation.ts";
import { AgentInspectionService } from "../../src/services/inspection.ts";
import type { LaunchHost } from "../../src/services/launch.ts";
import { MessagingServiceImpl } from "../../src/services/messaging.ts";
import { CoalescingNotifier } from "../../src/services/owner-notices.ts";
import { RecoveryService } from "../../src/services/recovery.ts";
import { StatusTrackerService } from "../../src/services/status-tracker.ts";
import { createReconcileScheduler } from "../../src/services/journal-reconcile.ts";
import type { ReconcileScheduler } from "../../src/ports/journal-reconcile.ts";
import { FakeHc } from "./fake-hc.ts";
import {
  ownerIdentity,
  RecordingNotifier,
  ScriptedChildSession,
  serviceWorld,
  type ServiceWorld,
} from "./service-harness.ts";
import { settingsWith } from "./store-fixtures.ts";

export const PI_PATH = "/opt/pi/bin/pi";
export const EXTENSION_PATH = "/opt/pelegate/src/index.ts";
export const WORK_DIR = "/work";

type Cleanup = { after(fn: () => unknown): void } & Pick<TestContext, "mock">;

export function definition(
  name: string,
  frontmatter: AgentDefinition["frontmatter"] = {},
): AgentDefinition {
  return {
    name,
    path: `/defs/${name}.md`,
    origin: "global",
    frontmatter: { description: `${name} agent`, ...frontmatter },
    body: "",
  };
}

class Catalog implements DefinitionCatalog {
  readonly defs = new Map<string, AgentDefinition>();
  async list(): Promise<DefinitionListing> {
    const definitions = [...this.defs.values()].map((d) => ({
      ...d,
      frontmatter: { enabled: true, harness: "pi" as const, ...d.frontmatter },
    }));
    return { definitions, warnings: [] };
  }
  async get(name: string): Promise<AgentDefinition | undefined> {
    return this.defs.get(name);
  }
  async plan(): Promise<LaunchPlan> {
    return { args: [], dispose: async () => undefined };
  }
}

/** SessionReader over the session files the simulated children "create". */
export class Sessions implements SessionReader {
  readonly byId = new Map<string, SessionFileInfo>();
  add(sessionId: string, cwd: string, dir: string): SessionFileInfo {
    const existing = this.byId.get(sessionId);
    if (existing) return existing;
    const info: SessionFileInfo = {
      sessionId,
      path: join(dir, `1_${sessionId}.jsonl`),
      cwd,
      retired: false,
    };
    this.byId.set(sessionId, info);
    return info;
  }
  async locate(
    ref: { path: string } | { sessionId: string },
  ): Promise<SessionFileInfo | undefined> {
    if ("sessionId" in ref) return this.byId.get(ref.sessionId);
    return [...this.byId.values()].find((s) => s.path === ref.path);
  }
  async read(): Promise<Transcript> {
    throw new Error("lifecycle world: transcripts are not scripted");
  }
}

/** A ChildSession that goes busy when it is given a message and tells hc, as pi does. */
export class LifecycleChildSession extends ScriptedChildSession {
  readonly #hc: FakeHc;
  readonly #terminal: TerminalId;
  constructor(hc: FakeHc, terminal: TerminalId, id: string, file: string) {
    super(id, file);
    this.#hc = hc;
    this.#terminal = terminal;
  }
  override sendUserMessage(
    text: string,
    mode: Parameters<ScriptedChildSession["sendUserMessage"]>[1],
  ): void {
    super.sendUserMessage(text, mode);
    this.idle = false;
    if (this.#hc.peek(this.#terminal))
      this.#hc.setStatus(this.#terminal, { state: "working", app: "pi" });
  }
  /** pi finished a run: report idle and a turn to hc, then notify the runtime. */
  override settle(info: SettledInfo = { aborted: false }): void {
    // A core restart removed the terminal from hc; pi, not knowing, still settles.
    if (this.#hc.peek(this.#terminal)) {
      this.#hc.setStatus(this.#terminal, { state: "idle", app: "pi" });
      this.#hc.bumpTurn(this.#terminal);
    }
    super.settle(info);
  }
}

/** One simulated child process. */
export class Child {
  readonly terminal: HcTerminal;
  readonly params: HcRunParams;
  readonly identity: SelfIdentity;
  readonly session: LifecycleChildSession;
  readonly runtime: ChildRuntime;
  readonly startup: Promise<ChildStartup>;
  alive = true;
  /** Set by the world: the child's own delegation service, built on first use. */
  readonly #world: LifecycleWorld;
  #delegation: Delegation | undefined;

  constructor(
    world: LifecycleWorld,
    terminal: HcTerminal,
    params: HcRunParams,
    identity: SelfIdentity,
    session: LifecycleChildSession,
    runtime: ChildRuntime,
    startup: Promise<ChildStartup>,
  ) {
    this.#world = world;
    this.terminal = terminal;
    this.params = params;
    this.identity = identity;
    this.session = session;
    this.runtime = runtime;
    this.startup = startup;
  }

  get label(): string {
    return this.identity.child!.label;
  }

  get mailbox(): string {
    return this.identity.child!.mailbox;
  }

  /** The child's own delegate_agent service (it runs as a child: depth, allowed definitions). */
  get delegation(): Delegation {
    this.#delegation ??= this.#world.delegationFor(this.identity, this.runtime.effectiveSettings());
    return this.#delegation;
  }

  /** pi finishes the current run with `text`; resolves when the runtime has written the result. */
  async finish(text: string, extra: Partial<SettledInfo> = {}): Promise<void> {
    this.session.settle({ aborted: false, finalText: text, ...extra });
    await this.runtime.whenIdle();
  }

  /** The process dies without a goodbye: its runtime stops (its claim is released). */
  die(): void {
    if (!this.alive) return;
    this.alive = false;
    this.#delegation?.dispose();
    void this.runtime.stop();
  }
}

/** Store methods that change the mailbox; a stopped service instance must not call any. */
const WRITES = new Set([
  "claim",
  "reset",
  "remove",
  "writeBootstrap",
  "writeStartup",
  "writeState",
  "append",
  "delete",
  "markProcessed",
]);

export interface StoreWrite {
  /** Index into `LifecycleWorld.owners`. */
  side: number;
  method: string;
}

export interface OwnerSide {
  /** Position in `LifecycleWorld.owners`. */
  index: number;
  coalescer: CoalescingNotifier;
  delegation: Delegation;
  messaging: MessagingServiceImpl;
  status: StatusTrackerService;
  recovery: RecoveryService;
  inspection: AgentInspectionService;
  /**
   * The side's reconcile scheduler over the world's follower, one per owner process as
   * runtime/owner-side.ts builds it: the status tracker's full read and the owner watcher's
   * backstop (#365). Started after both, as the owner root starts it.
   */
  reconcile: ReconcileScheduler;
}

export interface LifecycleOptions {
  settings?: Settings;
  coreId?: string;
  /** Default 0: notices are delivered as they arrive, so a test can count them. */
  coalesceMs?: number;
  /** What the simulated child does when launched: start normally (default) or never start. */
  childMode?: "run" | "silent";
}

export class LifecycleWorld {
  readonly w: ServiceWorld;
  readonly catalog = new Catalog();
  readonly sessions = new Sessions();
  readonly children: Child[] = [];
  readonly runs: HcRunParams[] = [];
  childMode: "run" | "silent";
  owner!: OwnerSide;
  /** Every owner side ever built, newest last; an earlier one is "the old process". */
  readonly owners: OwnerSide[] = [];
  readonly sessionDir: string;
  /** Every mailbox write the owner sides made, in order. */
  readonly writes: StoreWrite[] = [];
  /** `writes.length` when each side was stopped. */
  readonly stoppedAt = new Map<number, number>();
  #ownerTerminal: TerminalId | undefined;
  readonly #parentIdentity: SelfIdentity;

  constructor(options: LifecycleOptions = {}) {
    const settings =
      options.settings ?? settingsWith({ mailbox: { noticeCoalesceMs: options.coalesceMs ?? 0 } });
    this.w = serviceWorld({ settings, coreId: options.coreId ?? "core-1" });
    // The fake hc must treat the `env -S` wrapper as a pi program (interrupt = Esc, not Ctrl-C).
    this.w.hc = new FakeHc({
      now: () => this.w.clock.now(),
      coreId: options.coreId ?? "core-1",
      programFor: (argv) => (argv.includes(PI_PATH) ? "pi" : "plain"),
    });
    this.childMode = options.childMode ?? "run";
    this.sessionDir = join(this.w.dir, "sessions");
    mkdirSync(this.sessionDir, { recursive: true });
    this.#parentIdentity = ownerIdentity({
      agentDir: this.w.dir,
      terminalId: "t1",
    });
    this.w.identity = this.#parentIdentity;
    this.w.deps.identity = this.#parentIdentity;
    this.catalog.defs.set("scout", definition("scout"));
    this.catalog.defs.set("lead", definition("lead", { agents: ["scout"] }));
    this.#hookRun();
    this.#watchFinished();
  }

  // ---- hc side: children ------------------------------------------------------------------------

  #hookRun(): void {
    const hc = this.w.hc;
    const realRun = hc.run.bind(hc);
    hc.run = async (params, signal) => {
      const terminal = await realRun(params, signal);
      if (params.env.PELEGATE_MAILBOX === undefined) return terminal;
      this.runs.push(params);
      if (this.childMode === "run") this.#spawnChild(terminal, params);
      return terminal;
    };
  }

  #spawnChild(terminal: HcTerminal, params: HcRunParams): void {
    const { w } = this;
    const resume = params.argv.indexOf("--session");
    const fresh = params.argv.indexOf("--session-id");
    let sessionId: string;
    if (fresh >= 0) sessionId = params.argv[fresh + 1]!;
    else {
      const file = params.argv[resume + 1]!;
      const found = [...this.sessions.byId.values()].find((s) => s.path === file);
      if (!found) throw new Error(`lifecycle world: resume of unknown session file ${file}`);
      sessionId = found.sessionId;
    }
    const info = this.sessions.add(sessionId, params.cwd, this.sessionDir);
    writeFileSync(info.path, "{}\n");
    const parsed = parseChildIdentity(params.env, {
      sessionId,
      sessionFile: info.path,
      cwd: params.cwd,
      agentDir: params.env.PI_CODING_AGENT_DIR!,
      dataRoot: params.env.PELEGATE_DATA_DIR!,
      terminalId: terminal.address,
    });
    if (!parsed.ok) throw new Error(`lifecycle world: ${parsed.error.message}`);
    const identity = parsed.value;
    const session = new LifecycleChildSession(w.hc, terminal.address, sessionId, info.path);
    const runtime = new ChildRuntime({
      ...w.deps,
      identity,
      store: w.store,
      evidence: w.evidence,
      hc: w.hc,
      session,
    });
    // Started on the next macrotask, as pi loads the extension after hc has returned from run.
    const startup = new Promise<ChildStartup>((resolve, reject) => {
      setImmediate(() => runtime.start().then(resolve, reject));
    });
    startup.catch(() => undefined);
    this.children.push(new Child(this, terminal, params, identity, session, runtime, startup));
  }

  #watchFinished(): void {
    this.w.hc.subscribe({}, (item) => {
      if (item.kind !== "event") return;
      if (item.event.type !== "finished" && item.event.type !== "removed") return;
      for (const child of this.children)
        if (child.terminal.address === item.event.terminal) child.die();
    });
  }

  /** The newest child process of `label`. */
  child(label: string): Child {
    const found = [...this.children].reverse().find((c) => c.label === label);
    if (!found) throw new Error(`lifecycle world: no child process for ${label}`);
    return found;
  }

  /** hc's view of the live pelegate terminals (finished ones excluded). */
  async liveTerminals(): Promise<HcTerminal[]> {
    const all = await this.w.hc.list({ all: true });
    return all.terminals.filter(
      (t) => t.labels["pelegate.run"] !== undefined && t.state === "live",
    );
  }

  /** Every pelegate terminal hc still knows, finished ones included. */
  async knownTerminals(): Promise<HcTerminal[]> {
    const all = await this.w.hc.list({ all: true });
    return all.terminals.filter((t) => t.labels["pelegate.run"] !== undefined);
  }

  // ---- the owner ---------------------------------------------------------------------------------

  get settings(): Settings {
    return this.w.settings;
  }

  /** Terminal t1 is the owner's own terminal, the parent of every launch. */
  async createOwnerTerminal(): Promise<void> {
    if (this.#ownerTerminal) return;
    const t = await this.w.hc.run({
      argv: ["owner-shell"],
      cwd: WORK_DIR,
      env: {},
      labels: {},
      outlive_parent: true,
      no_notify: true,
    });
    this.#ownerTerminal = t.address;
  }

  #delegationDeps(
    identity: SelfIdentity,
    settings: Settings,
    store: DelegationDeps["store"] = this.w.store,
  ): DelegationDeps {
    const host: LaunchHost = {
      resolveCommand: async (command) =>
        command === this.w.settings.launch.piCommand
          ? PI_PATH
          : command === this.w.settings.launch.claudeCommand
            ? "/opt/claude/bin/claude"
            : undefined,
      pathKind: async (path) =>
        path === WORK_DIR || path === this.sessionDir ? "directory" : "missing",
      runCommand: async () => ({ ok: true, stdout: "[]" }),
      readClaudeSettings: async () => ({ ok: true, files: [] }),
    };
    return {
      ...this.w.deps,
      settings,
      identity,
      hc: this.w.hc,
      store,
      evidence: this.w.evidence,
      sessions: this.sessions,
      catalog: this.catalog,
      host,
      ownerEnv: { PATH: "/usr/bin" },
      extensionPath: EXTENSION_PATH,
      claudeRuntime: { nodePath: "/usr/bin/node", mainPath: "/opt/pelegate/src/cli/main.ts" },
      delegationEnabled: definitionDelegationEnabled,
      translate: translateNeutral,
      asLeaf: (d) => {
        const { agents: _agents, ...rest } = d.frontmatter;
        return { ...d, frontmatter: rest };
      },
      // The model the fake child reports (service-harness modelInfo), so the startup echo check passes.
      ownerModel: () => "test-model",
      trustsProject: () => true,
    };
  }

  /** A Delegation service for a process with `identity` (a child delegating its own children). */
  delegationFor(identity: SelfIdentity, settings: Settings): Delegation {
    return new Delegation(this.#delegationDeps(identity, settings));
  }

  /** The shared store, as seen by one owner side: mailbox writes are logged under its index. */
  #trackedStore(side: number): typeof this.w.store {
    const log = this.writes;
    return new Proxy(this.w.store, {
      get: (target, prop, receiver) => {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (typeof prop === "string" && WRITES.has(prop)) log.push({ side, method: prop });
          return value.apply(target, args);
        };
      },
    });
  }

  /** Writes a stopped side made after it was stopped; must stay empty. */
  writesAfterStop(side: OwnerSide): StoreWrite[] {
    const at = this.stoppedAt.get(side.index);
    if (at === undefined)
      throw new Error(`lifecycle world: owner side ${side.index} is not stopped`);
    return this.writes.slice(at).filter((x) => x.side === side.index);
  }

  /** Builds a fresh set of owner services over the shared store and hc (a new owner process). */
  buildOwner(): OwnerSide {
    const w = { ...this.w, store: this.#trackedStore(this.owners.length) };
    const coalescer = new CoalescingNotifier({
      inner: w.notifier,
      clock: w.clock,
      logger: w.logger,
      settings: () => w.settings,
    });
    // Wired as the owner root wires it: close on result goes through the delegation service.
    const delegation = new Delegation(this.#delegationDeps(w.identity, w.settings, w.store));
    const reconcile = createReconcileScheduler({
      clock: w.clock,
      logger: w.logger,
      settings: w.settings,
      store: w.store,
      scopeId: w.identity.scopeId,
      follower: w.journal.follower,
    });
    const journal = { follower: w.journal.follower, reconcile };
    const status = new StatusTrackerService({
      ...w.deps,
      journal,
      hc: w.hc,
      store: w.store,
      sessions: this.sessions,
      notifier: coalescer,
      closeFinished: (label, runId, signal) => delegation.closeAfterResult(label, runId, signal),
    });
    const side: OwnerSide = {
      index: this.owners.length,
      coalescer,
      delegation,
      messaging: new MessagingServiceImpl({
        ...w.deps,
        journal,
        store: w.store,
        evidence: w.evidence,
        hc: w.hc,
        notifier: coalescer,
        onMarked: () => status.noteMailboxChange(),
      }),
      status,
      recovery: new RecoveryService({
        ...w.deps,
        hc: w.hc,
        store: w.store,
        evidence: w.evidence,
        sessions: this.sessions,
        notifier: coalescer,
        status,
      }),
      inspection: new AgentInspectionService({
        ...w.deps,
        hc: w.hc,
        store: w.store,
        evidence: w.evidence,
        sessions: this.sessions,
        catalog: this.catalog,
        status,
      }),
      reconcile,
    };
    this.owners.push(side);
    this.owner = side;
    return side;
  }

  /**
   * session_start: recover, then start the notifier, the status tracker, the watcher and the
   * reconcile scheduler.
   */
  async startOwner(side: OwnerSide = this.buildOwner()): Promise<OwnerSide> {
    await this.createOwnerTerminal();
    this.owner = side;
    await side.coalescer.start();
    await side.recovery.recover();
    await side.status.start();
    await side.messaging.start();
    await side.reconcile.start();
    await this.flush();
    return side;
  }

  /** session_shutdown: stop every background piece and dispose the delegation. Idempotent. */
  async stopOwner(side: OwnerSide = this.owner): Promise<void> {
    side.delegation.dispose();
    await side.reconcile.stop();
    await side.messaging.stop();
    await side.status.stop();
    await side.coalescer.stop();
    if (!this.stoppedAt.has(side.index)) this.stoppedAt.set(side.index, this.writes.length);
  }

  // ---- driving time -----------------------------------------------------------------------------

  /** Lets promise callbacks run. */
  async settle(times = 6): Promise<void> {
    for (let i = 0; i < times; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  /**
   * Lets every watcher notice what changed: promises run, the follower and store polls fire, and the
   * notice coalescing window closes. Time moves a little, never past a health threshold.
   */
  async flush(rounds = 3): Promise<void> {
    const { clock, settings } = this.w;
    for (let i = 0; i < rounds; i++) {
      await this.settle();
      clock.advance(settings.mailbox.watchFallbackPollMs);
      await this.settle();
    }
    clock.advance(settings.mailbox.noticeCoalesceMs);
    await this.settle();
  }

  /**
   * Awaits `promise` while advancing the fake clock in `statusPollMs` steps, so the owner's
   * startup wait (clock.sleep) and the children's timers progress without real sleeps.
   */
  async drive<T>(promise: Promise<T>, maxSteps = 4000): Promise<T> {
    let done = false;
    let value: T | undefined;
    let failure: unknown;
    let failed = false;
    promise.then(
      (v) => {
        done = true;
        value = v;
      },
      (e) => {
        done = true;
        failed = true;
        failure = e;
      },
    );
    for (let step = 0; step < maxSteps && !done; step++) {
      await this.settle();
      if (done) break;
      this.w.clock.advance(this.w.settings.launch.statusPollMs);
    }
    await this.settle();
    if (!done)
      throw new Error("lifecycle world: the operation did not finish while driving the clock");
    if (failed) throw failure;
    return value as T;
  }

  // ---- what the owner saw -------------------------------------------------------------------------

  get notifier(): RecordingNotifier {
    return this.w.notifier;
  }

  /** Delivered notices, oldest first. */
  seen(): OwnerNotice[] {
    return [...this.w.notifier.delivered];
  }

  /** Delivered notices of one kind. */
  seenOf(kind: OwnerNotice["kind"]): OwnerNotice[] {
    return this.seen().filter((n) => n.kind === kind);
  }

  cleanup(): void {
    for (const child of this.children) child.die();
    rmSync(this.w.dir, { recursive: true, force: true });
  }
}

/** A new world; the owner is built but not started. Cleans up when the test ends. */
/**
 * Replaces `fs.watch` with a watcher that never reports. The world runs on a fake clock, and the
 * store turns a watch event into a zero-delay fake timer, so a real event arriving between two
 * clock advances (macOS reports setup writes late) moves a store pass earlier than the poll tick
 * the test counts on, and a held notice then reaches its coalescing deadline inside one advance
 * (#265). The store's fake-clock poll still detects every change, deterministically.
 */
function silenceFsWatch(t: Cleanup): void {
  t.mock.method(fs, "watch", () => Object.assign(new EventEmitter(), { close: () => {} }));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

export function lifecycleWorld(t: Cleanup, options: LifecycleOptions = {}): LifecycleWorld {
  silenceFsWatch(t);
  const world = new LifecycleWorld(options);
  world.buildOwner();
  t.after(async () => {
    for (const side of world.owners) await world.stopOwner(side);
    world.cleanup();
  });
  return world;
}

export function expectOk<T>(outcome: Outcome<T>): T {
  if (!outcome.ok)
    throw new Error(`expected ok, got ${outcome.error.code}: ${outcome.error.message}`);
  return outcome.value;
}

export function expectFailure(outcome: Outcome<unknown>, code: ServiceError["code"]): ServiceError {
  if (outcome.ok) throw new Error(`expected ${code}, got ok`);
  if (outcome.error.code !== code)
    throw new Error(`expected ${code}, got ${outcome.error.code}: ${outcome.error.message}`);
  return outcome.error;
}
