// Stub services and tool-test helpers. Every stub method records its call and returns a scripted
// Outcome: a plausible ok value by default, or whatever the test sets with `setResult`/`fail`.
// Tool tests: `registerOne(def)` registers through the real adapters/pi-tools.ts registerAll and
// returns a handle whose `run(params)` calls the registered pi tool's execute.

import assert from "node:assert/strict";
import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import {
  registerAll,
  type PiToolHost,
  type ToolRegistration,
} from "../../src/adapters/pi-tools.ts";
import type {
  AgentView,
  AgentViewSnapshot,
  ChildRuntimeService,
  DelegateResult,
  DelegationService,
  InspectionService,
  MessagingService,
  Outcome,
  PeerService,
  ServiceError,
} from "../../src/ports/services.ts";
import type {
  ChildToolContext,
  GateInput,
  OwnerServices,
  ToolContext,
  ToolDef,
  ToolScope,
} from "../../src/ports/tool.ts";
import type { SelfIdentity } from "../../src/ports/runtime.ts";
import { DEFAULTS, type Settings } from "../../src/settings/schema.ts";
import { FakeClock } from "./fake-clock.ts";

// ---------------------------------------------------------------------------------------------
// Scripted stubs

export interface RecordedCall {
  method: string;
  args: unknown[];
}

/** A service interface plus its call log and scripting hooks. */
export type Stub<I> = I & {
  calls: RecordedCall[];
  /** Arguments of every call to `method`, in order. */
  callsOf(method: keyof I & string): unknown[][];
  /** Make `method` return `value` from now on. */
  setResult(method: keyof I & string, value: unknown): void;
  /** Make `method` return `{ ok: false, error }` from now on. */
  fail(method: keyof I & string, error: ServiceError): void;
};

const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });

function scripted<I extends object>(defaults: {
  [K in keyof I]: () => unknown;
}): Stub<I> {
  const calls: RecordedCall[] = [];
  const overrides = new Map<string, unknown>();
  const stub: Record<string, unknown> = {
    calls,
    callsOf: (method: string) => calls.filter((c) => c.method === method).map((c) => c.args),
    setResult: (method: string, value: unknown) => void overrides.set(method, value),
    fail: (method: string, error: ServiceError) => void overrides.set(method, { ok: false, error }),
  };
  for (const [method, make] of Object.entries(defaults) as [string, () => unknown][]) {
    stub[method] = async (...args: unknown[]) => {
      calls.push({ method, args });
      return overrides.has(method) ? overrides.get(method) : make();
    };
  }
  return stub as Stub<I>;
}

/** A ServiceError for tests, with a cause and an action. */
export const serviceError = (patch: Partial<ServiceError> = {}): ServiceError => ({
  code: "not_found",
  message: 'No agent labelled "ghost" exists.',
  action: "Call list_agents to see the labels you own.",
  ...patch,
});

export const delegateResult = (patch: Partial<DelegateResult> = {}): DelegateResult => ({
  label: "reviewer",
  runId: "11111111-1111-4111-8111-111111111111",
  requestId: "22222222-2222-4222-8222-222222222222",
  terminalId: "t-1",
  definition: "reviewer",
  cwd: "/work/project",
  sessionId: "33333333-3333-4333-8333-333333333333",
  attachCommand: "hc attach t-1",
  warnings: [],
  ...patch,
});

const receipt = () => ({
  label: "reviewer",
  recordId: "44444444-4444-4444-8444-444444444444",
  requestId: "22222222-2222-4222-8222-222222222222",
  attachments: [],
});

export const stubDelegation = (): Stub<DelegationService> =>
  scripted<DelegationService>({
    delegate: () => ok(delegateResult()),
    resume: () => ok(delegateResult()),
    stop: () =>
      ok({
        label: "reviewer",
        stopped: ["reviewer"],
        removed: ["t-1"],
        tasks: [],
        warnings: [],
      }),
  });

export const stubMessaging = (): Stub<MessagingService> =>
  scripted<MessagingService>({
    start: () => undefined,
    stop: () => undefined,
    steer: () => ok(receipt()),
    interrupt: () => ok({ ...receipt(), hc: { key: "Escape", outcome: "stopped" } }),
    reply: () => ok(receipt()),
  });

export const stubInspection = (): Stub<InspectionService> =>
  scripted<InspectionService>({
    listAgents: () => ok({ agents: [], definitions: [], warnings: [] }),
    inspect: () =>
      ok({
        label: "reviewer",
        terminalId: "t-1",
        liveness: "live",
        activity: "working",
        screen: "$ ",
        complete: true,
        truncated: false,
      }),
    transcript: () =>
      ok({
        label: "reviewer",
        sessionFile: "/s/session.jsonl",
        entries: [],
        truncated: false,
      }),
    readEvidence: () =>
      ok({
        item: {
          id: "e-1",
          name: "notes.md",
          sha256: "0".repeat(64),
          bytes: 5,
          createdAt: 0,
        },
        text: "hello",
        firstLine: 1,
        lineCount: 1,
        truncated: false,
      }),
  });

export const stubPeers = (): Stub<PeerService> =>
  scripted<PeerService>({
    start: () => undefined,
    stop: () => undefined,
    list: () => ok({ peers: [] }),
    message: () =>
      ok({
        peer: {
          sessionId: "s-2",
          name: "peer",
          cwd: "/work",
          terminalId: "t-2",
        },
        recordId: "55555555-5555-4555-8555-555555555555",
      }),
  });

export const emptySnapshot = (): AgentViewSnapshot => ({
  agents: [],
  stale: false,
  unavailable: false,
});

export class StubAgentView implements AgentView {
  snapshotValue: AgentViewSnapshot = emptySnapshot();
  local: ReturnType<AgentView["localActivity"]> = "idle";
  #listeners = new Set<() => void>();
  snapshot(): AgentViewSnapshot {
    return this.snapshotValue;
  }
  localActivity(): ReturnType<AgentView["localActivity"]> {
    return this.local;
  }
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }
  /** Notify listeners, as the status tracker does. */
  emit(): void {
    for (const l of this.#listeners) l();
  }
}

export const stubChildRuntime = (): Stub<ChildRuntimeService> & {
  view: StubAgentView;
} => {
  const stub = scripted<Omit<ChildRuntimeService, "view">>({
    start: () => ({
      status: "ready",
      requestId: "22222222-2222-4222-8222-222222222222",
    }),
    stop: () => undefined,
    awaitOwner: () => ok({ askId: "a-1", requestId: "22222222-2222-4222-8222-222222222222" }),
    notifyOwner: () =>
      ok({
        messageId: "m-1",
        requestId: "22222222-2222-4222-8222-222222222222",
      }),
    attachHandoff: () => ok({ requestId: "22222222-2222-4222-8222-222222222222", selected: [] }),
  });
  return Object.assign(stub, {
    view: new StubAgentView(),
  }) as Stub<ChildRuntimeService> & {
    view: StubAgentView;
  };
};

export interface StubServices {
  delegation: Stub<DelegationService>;
  messaging: Stub<MessagingService>;
  inspection: Stub<InspectionService>;
  peers: Stub<PeerService>;
}

export const makeStubServices = (): StubServices => ({
  delegation: stubDelegation(),
  messaging: stubMessaging(),
  inspection: stubInspection(),
  peers: stubPeers(),
});

// ---------------------------------------------------------------------------------------------
// Contexts

/** DEFAULTS cloned and patched: `settingsWith((s) => (s.delegation.allowAgentCwdOverride = true))`. */
export const settingsWith = (patch: (s: Settings) => void): Settings => {
  const s = structuredClone(DEFAULTS);
  patch(s);
  return s;
};

export const ownerScope = (patch: Partial<ToolScope> = {}): ToolScope => ({
  depth: 0,
  isChild: false,
  insideHc: true,
  ...patch,
});

export const gateInput = (
  settings: Settings = DEFAULTS,
  scope: ToolScope = ownerScope(),
): GateInput => ({
  settings,
  scope,
});

export const identity = (patch: Partial<SelfIdentity> = {}): SelfIdentity => ({
  role: "owner",
  sessionId: "sess-owner",
  cwd: "/work/project",
  agentDir: "/home/test/.pi/agent",
  dataRoot: "/home/test/.pi/agent/pelegate",
  scopeId: "sess-owner",
  depth: 0,
  terminalId: "t-owner",
  ...patch,
});

export interface ContextOptions {
  settings?: Settings;
  scope?: ToolScope;
  identity?: SelfIdentity;
  toolCallId?: string;
  /** Replace individual stubs; the rest stay default. */
  services?: Partial<StubServices>;
}

export interface OwnerHarness {
  ctx: ToolContext;
  stubs: StubServices;
  clock: FakeClock;
}

export function makeToolContext(options: ContextOptions = {}): OwnerHarness {
  const stubs = { ...makeStubServices(), ...options.services };
  const clock = new FakeClock();
  const ctx: ToolContext = {
    settings: options.settings ?? DEFAULTS,
    services: stubs as OwnerServices,
    scope: options.scope ?? ownerScope(),
    identity: options.identity ?? identity(),
    clock,
    toolCallId: options.toolCallId ?? "call-1",
  };
  return { ctx, stubs, clock };
}

export interface ChildHarness {
  ctx: ChildToolContext;
  stubs: StubServices;
  child: ReturnType<typeof stubChildRuntime>;
  clock: FakeClock;
}

export function makeChildToolContext(
  options: ContextOptions & {
    child?: ReturnType<typeof stubChildRuntime>;
  } = {},
): ChildHarness {
  const scope = options.scope ?? ownerScope({ depth: 1, isChild: true });
  const owner = makeToolContext({
    ...options,
    scope,
    identity: options.identity ?? identity({ role: "child", depth: 1 }),
  });
  const child = options.child ?? stubChildRuntime();
  return {
    ctx: { ...owner.ctx, child },
    stubs: owner.stubs,
    child,
    clock: owner.clock,
  };
}

// ---------------------------------------------------------------------------------------------
// Fake pi tool host (mirrors adapters/pi-tools.test.ts)

/** Mirrors pi: registering a direct tool (re)activates it; setActiveTools replaces the set. */
export class FakePi implements PiToolHost {
  tools = new Map<string, ToolDefinition>();
  registrations: string[] = [];
  active: string[] = ["read", "bash"];
  setCalls: string[][] = [];
  registerTool(tool: ToolDefinition<any, any, any>): void {
    this.tools.set(tool.name, tool);
    this.registrations.push(tool.name);
    if (!this.active.includes(tool.name)) this.active.push(tool.name);
  }
  getActiveTools(): string[] {
    return [...this.active];
  }
  setActiveTools(names: string[]): void {
    this.setCalls.push([...names]);
    this.active = [...names];
  }
}

export interface ToolRun {
  text: string;
  isError: boolean;
  details: Record<string, unknown>;
}

export interface RegisteredTool {
  pi: FakePi;
  registration: ToolRegistration;
  /** The tool as pi sees it. */
  tool: ToolDefinition<any, any, any>;
  /** Its parameter schema as registered. */
  schema: TSchema;
  /** Property names of the registered schema. */
  properties(): string[];
  /** Call the registered tool's execute, as pi would. */
  run(params: unknown, signal?: AbortSignal): Promise<ToolRun>;
}

/**
 * Register one def through the real `registerAll`. Gate and context default to DEFAULTS and a
 * fresh stub harness; pass `harness` to keep the stubs and `gate` to change settings or scope.
 */
export function registerOne<C extends ToolContext>(
  def: ToolDef<any, C>,
  options: { gate?: GateInput; ctx?: C } = {},
): RegisteredTool & { stubs?: StubServices } {
  const pi = new FakePi();
  const gate = options.gate ?? gateInput();
  const ctx =
    options.ctx ?? (makeToolContext({ settings: gate.settings, scope: gate.scope }).ctx as C);
  const registration = registerAll(
    pi,
    [def],
    () => ctx,
    () => gate,
  );
  const tool = pi.tools.get(def.name);
  assert.ok(tool, `registerAll did not register "${def.name}"`);
  return {
    pi,
    registration,
    tool,
    schema: tool.parameters as TSchema,
    properties: () => Object.keys((tool.parameters as { properties: object }).properties),
    async run(params, signal) {
      const result = await tool.execute(
        "call-1",
        params,
        signal,
        undefined,
        {} as ExtensionToolContext,
      );
      const first = result.content[0];
      return {
        text: first && first.type === "text" ? first.text : "",
        isError: result.isError === true,
        details: (result.details ?? {}) as Record<string, unknown>,
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Schema checks

function plain(value: unknown, path: string): unknown {
  if (value instanceof RegExp) assert.fail(`RegExp at ${path}; schemas must be plain JSON (R16)`);
  if (typeof value === "function")
    assert.fail(`function at ${path}; schemas must be plain JSON (R16)`);
  if (Array.isArray(value)) return value.map((v, i) => plain(v, `${path}[${i}]`));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      assert.notEqual(k, "pattern", `\`pattern\` at ${path}; validate in execute instead (R16)`);
      out[k] = plain(v, `${path}.${k}`);
    }
    return out;
  }
  return value;
}

/** R16: the schema survives a JSON round trip unchanged and holds no `pattern` or RegExp. */
export function assertJsonRoundTrip(schema: unknown): void {
  const own = plain(schema, "schema");
  assert.deepEqual(JSON.parse(JSON.stringify(schema)), own);
}
