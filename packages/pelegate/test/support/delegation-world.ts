// Shared world for the delegation tests: the service harness plus a fake definition catalog, fake
// session reader and host, a scripted child (what it writes to startup.json when `terminal.run`
// returns), and helpers to seed agents. delegation-world.test.ts checks that the fakes and the
// cleanliness assertion can fail.

import { definitionDelegationEnabled } from "../../src/definitions/agent-definitions.ts";
import { translateNeutral } from "../../src/definitions/neutral-definitions.ts";
import assert from "node:assert/strict";
import {
  ownerIdentity,
  OWNER_SESSION_ID,
  SCOPE_ID,
  serviceWorld,
  type ServiceWorld,
  type ServiceWorldOptions,
} from "./service-harness.ts";
import { settingsWith } from "./store-fixtures.ts";
import type {
  AgentDefinition,
  DefinitionCatalog,
  DefinitionListing,
  LaunchPlan,
  LaunchPlanOptions,
} from "../../src/ports/definitions.ts";
import type { HcRunParams, HcTerminal } from "../../src/ports/hc.ts";
import type {
  AgentLifecycle,
  AgentState,
  StartupEcho,
  StartupStage,
} from "../../src/ports/records.ts";
import type { Outcome, ServiceError } from "../../src/ports/services.ts";
import type { SessionFileInfo, SessionReader, Transcript } from "../../src/ports/store.ts";
import { Delegation, type DelegationDeps } from "../../src/services/delegation.ts";
import type { LaunchHost } from "../../src/services/launch.ts";
import { agentLabels } from "../../src/services/shared/hc-labels.ts";

export { OWNER_SESSION_ID, SCOPE_ID, settingsWith };

export const PI_PATH = "/opt/pi/bin/pi";
export const EXTENSION_PATH = "/opt/pelegate/src/index.ts";
export const WORK_DIR = "/work";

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

export class FakeCatalog implements DefinitionCatalog {
  readonly defs = new Map<string, AgentDefinition>();
  readonly plans: { definition: string; options: LaunchPlanOptions }[] = [];
  disposed = 0;
  /** Thrown from `plan`. */
  planError?: Error;
  /** Args every plan contributes. */
  planArgs: string[] = [];
  /** Warnings every plan reports. */
  planWarnings?: string[];
  /** Set as the real catalog does for a harness that spells models its own way. */
  inheritedModel?: (ownerModel: string) => string | undefined;
  /** Reject other models the way DefinitionCatalog.plan does (D1). */
  allowedModels?: string[];

  async list(): Promise<DefinitionListing> {
    const definitions = [...this.defs.values()].map((d) => ({
      ...d,
      frontmatter: { enabled: true, harness: "pi" as const, ...d.frontmatter },
    }));
    return { definitions, warnings: [] };
  }
  async get(name: string): Promise<AgentDefinition | undefined> {
    const found = this.defs.get(name);
    return found && found.frontmatter.enabled !== false ? found : undefined;
  }
  async plan(def: AgentDefinition, options: LaunchPlanOptions): Promise<LaunchPlan> {
    if (this.planError) throw this.planError;
    if (
      options.model !== undefined &&
      this.allowedModels &&
      !this.allowedModels.includes(options.model)
    )
      throw new Error(
        `Model override ${JSON.stringify(options.model)} refused: it is not in delegation.allowedAgentModels.`,
      );
    if (
      options.thinking !== undefined &&
      !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(options.thinking)
    )
      throw new Error(`Thinking level ${JSON.stringify(options.thinking)} is not valid.`);
    this.plans.push({ definition: def.name, options });
    return {
      args: [...this.planArgs, ...(options.model === undefined ? [] : ["--model", options.model])],
      ...(this.inheritedModel === undefined ? {} : { inheritedModel: this.inheritedModel }),
      ...(this.planWarnings === undefined ? {} : { warnings: this.planWarnings }),
      dispose: async () => {
        this.disposed += 1;
      },
    };
  }
}

export class FakeSessions implements SessionReader {
  readonly byId = new Map<string, SessionFileInfo>();
  async locate(
    ref: { path: string } | { sessionId: string },
  ): Promise<SessionFileInfo | undefined> {
    if ("sessionId" in ref) return this.byId.get(ref.sessionId);
    return [...this.byId.values()].find((s) => s.path === ref.path);
  }
  async read(): Promise<Transcript> {
    throw new Error("not used by delegation");
  }
  add(info: Partial<SessionFileInfo> & { sessionId: string }): SessionFileInfo {
    const full: SessionFileInfo = {
      path: `/agent/sessions/work/1_${info.sessionId}.jsonl`,
      cwd: WORK_DIR,
      retired: false,
      ...info,
    };
    this.byId.set(full.sessionId, full);
    return full;
  }
}

export type ChildMode =
  /** Writes startup `ready` as soon as it is launched. */
  | "ready"
  /** Writes startup `failed` (stage identity). */
  | "failed"
  /** Writes nothing. */
  | "silent"
  /** The program exits at once. */
  | "exit"
  /** Writes `ready` only when the owner reads the terminal screen (a late outcome). */
  | "late";

export interface SeedOptions {
  label: string;
  owner?: string;
  lifecycle?: AgentLifecycle;
  /** `live` (default), `finished`, or `none` (no terminal in hc). */
  terminal?: "live" | "finished" | "none";
  definition?: string;
  sessionId?: string;
  sessionFile?: string;
  depth?: number;
  coreId?: string;
  cwd?: string;
  /** The running-task summary the agent last published. */
  backgroundTasks?: AgentState["backgroundTasks"];
}

export interface Seeded {
  mailbox: string;
  runId: string;
  state: AgentState;
  terminal?: HcTerminal;
}

export class DelegationWorld {
  readonly w: ServiceWorld;
  readonly catalog = new FakeCatalog();
  readonly sessions = new FakeSessions();
  readonly dirs = new Set([WORK_DIR]);
  readonly commands = new Map([["pi", PI_PATH]]);
  /** What `runCommand` answers, and every command it was asked to run. */
  commandResult: Awaited<ReturnType<LaunchHost["runCommand"]>> = { ok: true, stdout: "[]" };
  readonly commandRuns: Parameters<LaunchHost["runCommand"]>[0][] =
    []; /** What `readClaudeSettings` answers. */
  settingsResult: Awaited<ReturnType<LaunchHost["readClaudeSettings"]>> = { ok: true, files: [] };
  /** Every terminal.run request. */
  readonly runs: HcRunParams[] = [];
  child: ChildMode = "ready";
  /** Set before `rebuild()` to give the service a process signaller (graceful stop of tasks). */
  signalProcess?: DelegationDeps["signalProcess"];
  deps!: DelegationDeps;
  svc!: Delegation;
  /** Called with each launched terminal after the child mode ran; tests hook extra effects here. */
  onRun?: (terminal: HcTerminal, params: HcRunParams) => void | Promise<void>;

  constructor(
    options: ServiceWorldOptions & { definitions?: string[]; ownerTerminal?: boolean } = {},
  ) {
    const settings = options.settings ?? settingsWith();
    this.w = serviceWorld({ ...options, settings, coreId: options.coreId ?? "core-1" });
    if (options.identity === undefined) {
      this.w.identity = ownerIdentity({
        agentDir: this.w.dir,
        ...(options.ownerTerminal === false ? {} : { terminalId: "t1" }),
      });
      this.w.deps.identity = this.w.identity;
    }
    for (const name of options.definitions ?? ["scout"])
      this.catalog.defs.set(name, definition(name));
    this.#hookRun();
    this.rebuild();
  }

  /** Terminal t1 stands for the owner's own terminal (the parent of every launch). */
  async start(): Promise<this> {
    if (this.w.identity.terminalId) {
      await this.#realRun({
        argv: ["owner-shell"],
        cwd: WORK_DIR,
        env: {},
        labels: {},
        outlive_parent: true,
        no_notify: true,
      });
    }
    return this;
  }

  #realRun!: (params: HcRunParams, signal?: AbortSignal) => Promise<HcTerminal>;

  #hookRun(): void {
    const hc = this.w.hc;
    this.#realRun = hc.run.bind(hc);
    hc.run = async (params, signal) => {
      const terminal = await this.#realRun(params, signal);
      if (params.env.PELEGATE_MAILBOX === undefined) return terminal;
      this.runs.push(params);
      this.#applyChild(terminal, params);
      await this.onRun?.(terminal, params);
      return terminal;
    };
    const realRead = hc.read.bind(hc);
    hc.read = async (terminal, params, signal) => {
      if (this.child === "late" && this.#lateWrite) {
        this.#lateWrite();
        this.#lateWrite = undefined;
      }
      return realRead(terminal, params, signal);
    };
  }

  #lateWrite?: () => void;

  /** What a `ready` child echoes in its startup outcome; `undefined` echoes nothing (an old child). */
  echo?: StartupEcho;
  /** What the owner's `realpath` returns per path; an unlisted path resolves to itself. */
  readonly realpaths = new Map<string, string>();

  #startup(
    params: HcRunParams,
    status: "ready" | "failed",
    stage: StartupStage = "identity",
  ): void {
    const mailbox = params.env.PELEGATE_MAILBOX!;
    const base = {
      version: 1 as const,
      runId: params.env.PELEGATE_RUN_ID!,
      ownerSessionId: params.env.PELEGATE_OWNER_SESSION_ID!,
      scopeId: params.env.PELEGATE_SCOPE!,
      label: params.env.PELEGATE_LABEL!,
      at: this.w.clock.now(),
    };
    this.w.store.writeStartup(
      mailbox,
      status === "ready"
        ? { ...base, status, ...(this.echo ? { echo: this.echo } : {}) }
        : { ...base, status, stage, error: "the identity label did not match" },
    );
  }

  #applyChild(terminal: HcTerminal, params: HcRunParams): void {
    switch (this.child) {
      case "ready":
        this.#startup(params, "ready");
        break;
      case "failed":
        this.#startup(params, "failed");
        break;
      case "exit":
        this.w.hc.exit(terminal.address, { exit_code: 3 });
        break;
      case "late":
        this.#lateWrite = () => this.#startup(params, "ready");
        break;
      case "silent":
        break;
    }
  }

  rebuild(): Delegation {
    const { w } = this;
    const host: LaunchHost = {
      resolveCommand: async (command) => this.commands.get(command),
      pathKind: async (path) => (this.dirs.has(path) ? "directory" : "missing"),
      runCommand: async (request) => {
        this.commandRuns.push(request);
        return this.commandResult;
      },
      readClaudeSettings: async () => this.settingsResult,
    };
    this.deps = {
      ...w.deps,
      hc: w.hc,
      store: w.store,
      evidence: w.evidence,
      sessions: this.sessions,
      catalog: this.catalog,
      host,
      ownerEnv: { PATH: "/usr/bin", CORE_ONLY_NOT_FORWARDED: "x" },
      extensionPath: EXTENSION_PATH,
      delegationEnabled: definitionDelegationEnabled,
      translate: translateNeutral,
      asLeaf: (d) => {
        const { agents: _agents, ...rest } = d.frontmatter;
        return { ...d, frontmatter: rest };
      },
      ownerModel: () => "owner/model",
      trustsProject: () => true,
      realpath: async (path) => this.realpaths.get(path) ?? path,
      ...(this.signalProcess ? { signalProcess: this.signalProcess } : {}),
    };
    this.svc = new Delegation(this.deps);
    return this.svc;
  }

  /** An agent that already exists in the mailbox store and hc. */
  async seed(opts: SeedOptions): Promise<Seeded> {
    const { w } = this;
    const owner = opts.owner ?? OWNER_SESSION_ID;
    const runId = w.ids.uuid();
    const mailbox = w.store.locate(SCOPE_ID, opts.label);
    const state: AgentState = {
      version: 1,
      runId,
      ownerSessionId: owner,
      scopeId: SCOPE_ID,
      label: opts.label,
      coreId: opts.coreId ?? "core-1",
      piSessionId: opts.sessionId ?? `session-${opts.label}`,
      ...(opts.sessionFile ? { piSessionFile: opts.sessionFile } : {}),
      definition: opts.definition ?? "scout",
      cwd: opts.cwd ?? WORK_DIR,
      depth: opts.depth ?? 1,
      lifecycle: opts.lifecycle ?? "running",
      ...(opts.backgroundTasks ? { backgroundTasks: opts.backgroundTasks } : {}),
      updatedAt: w.clock.now(),
    };
    const release = w.store.claim(mailbox);
    w.store.writeState(mailbox, state);
    release();
    let terminal: HcTerminal | undefined;
    if ((opts.terminal ?? "live") !== "none") {
      terminal = await this.#realRun({
        argv: [PI_PATH],
        cwd: WORK_DIR,
        env: {},
        labels: agentLabels({ runId, ownerSessionId: owner, scopeId: SCOPE_ID, label: opts.label }),
        outlive_parent: true,
        no_notify: true,
      });
      if (opts.terminal === "finished") {
        w.hc.exit(terminal.address);
        terminal = w.hc.peek(terminal.address);
      }
    }
    return { mailbox, runId, state, ...(terminal ? { terminal } : {}) };
  }

  /** Pelegate terminals (those with a run label) still in hc, finished ones included. */
  async pelegateTerminals(): Promise<HcTerminal[]> {
    const all = await this.w.hc.list({ all: true });
    return all.terminals.filter((t) => t.labels["pelegate.run"] !== undefined);
  }

  /** After a failed launch: no pelegate terminal, no mailbox, no claim, every plan disposed. */
  async assertClean(label?: string): Promise<void> {
    assert.deepEqual(
      (await this.pelegateTerminals()).map((t) => t.address),
      [],
      "no pelegate terminal may remain",
    );
    assert.deepEqual(this.w.store.scan(SCOPE_ID).entries, [], "no mailbox may remain");
    assert.equal(
      this.catalog.disposed,
      this.catalog.plans.length,
      "every launch plan must be disposed",
    );
    if (label !== undefined) {
      const release = this.w.store.claim(this.w.store.locate(SCOPE_ID, label));
      release();
      this.w.store.remove(this.w.store.locate(SCOPE_ID, label));
    }
  }
}

export async function newWorld(
  t: { after(fn: () => void): void },
  options: ConstructorParameters<typeof DelegationWorld>[0] = {},
): Promise<DelegationWorld> {
  const world = await new DelegationWorld(options).start();
  t.after(() => {
    world.svc.dispose();
    world.w.cleanup();
  });
  return world;
}

export function expectFailure(outcome: Outcome<unknown>, code: ServiceError["code"]): ServiceError {
  assert.equal(outcome.ok, false, `expected ${code}, got ok`);
  if (outcome.ok) throw new Error("unreachable");
  assert.equal(outcome.error.code, code, outcome.error.message);
  assert.ok(outcome.error.message.length > 0, "the error must state the cause");
  assert.ok(outcome.error.action.length > 0, "the error must state the action");
  return outcome.error;
}

export function expectOk<T>(outcome: Outcome<T>): T {
  assert.equal(
    outcome.ok,
    true,
    outcome.ok ? "" : `${outcome.error.code}: ${outcome.error.message}`,
  );
  if (!outcome.ok) throw new Error("unreachable");
  return outcome.value;
}
