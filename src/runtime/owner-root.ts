// The owner composition root (design section 2.1). Builds every owner-side service from the wiring
// contracts and ties them to pi's session lifecycle. Also exports the pieces the child root reuses
// (the runtime guard, the per-session base and the owner side a delegating child runs too), since
// the layer table classifies only this file, child-root.ts and index.ts as roots.
//
// Decisions:
// - Nothing starts in the factory (F4). The factory registers only `session_start` and
//   `session_shutdown` handlers. Tools and commands are registered in `session_start`: pi 1.8.0's
//   `getActiveTools`/`getAllTools` throw while extensions load ("Extension runtime not
//   initialized"), which the gate logic and the R15 collision check need, and pi applies a later
//   `registerTool` at once (`refreshTools` after bind) and builds the command autocomplete after
//   `session_start` returns.
// - The double-load guard is keyed per runtime: pi gives every extension of one runtime the same
//   `ctx.sessionManager`, so a second copy of pelegate (global install plus `--extension`) sees the
//   key taken and stays inactive. The key is released in `session_shutdown`, so /reload (a new
//   runtime and a new factory call) and a restart on the same runtime register again.
// - The notifier is attached in the factory, not in `session_start` (see NotifierSlot).
// - Background work starts after registration, without blocking `session_start`, under one
//   AbortController. `session_shutdown` aborts it, waits for it to unwind, then stops in the wiring
//   order: widget, services, `coalescer.stop()`, `PiNotifier.dispose()`, then the hc client.
// - Retention GC runs only in a top-level owner: the store's collect is data-root wide, and one
//   sweeper per tree is enough.
// - The default logger drops debug/info/warn and shows errors as a pi alert (re-entry guarded,
//   since the notifier logs when it has no context). TODO(root-logging): P3. No persistent log;
//   warnings are not visible anywhere. Current behavior: only errors reach the user.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveHcEndpoint, type HcEndpointFs } from "../backend/hc-endpoint.ts";
import { hcError } from "../backend/hc-rpc.ts";
import { CHILD_TOOLS } from "../child-tools/registry.ts";
import { COMMANDS } from "../commands/registry.ts";
import { createDefinitionCatalog } from "../definitions/catalog.ts";
import { asLeaf, definitionDelegationEnabled } from "../definitions/agent-definitions.ts";
import { KINDS } from "../kinds/registry.ts";
import type { AgentDefinition, DefinitionCatalog } from "../ports/definitions.ts";
import type { HcBackend, HcEndpoint, HcError } from "../ports/hc.ts";
import type {
  Clock,
  Env,
  IdGen,
  LogFields,
  Logger,
  Notifier,
  SelfIdentity,
  TraceSink,
} from "../ports/runtime.ts";
import type { AgentView, Outcome, PeerService } from "../ports/services.ts";
import type {
  CommandContext,
  GateInput,
  OwnerServices,
  ToolContext,
  ToolDef,
  ToolScope,
} from "../ports/tool.ts";
import type { Resolved } from "../settings/resolve.ts";
import { DEFAULTS, type Settings } from "../settings/schema.ts";
import { Delegation } from "../services/delegation.ts";
import { AgentInspectionService } from "../services/inspection.ts";
import type { LaunchHost } from "../services/launch.ts";
import { MessagingServiceImpl } from "../services/messaging.ts";
import { CoalescingNotifier } from "../services/owner-notices.ts";
import { RecoveryService } from "../services/recovery.ts";
import { PeerServiceImpl } from "../services/peers.ts";
import { RetentionLifecycle } from "../services/retention.ts";
import { StatusTrackerService } from "../services/status-tracker.ts";
import type { CommonDeps } from "../services/shared/deps.ts";
import { fail } from "../services/shared/outcome.ts";
import { FileEvidenceStore } from "../store/evidence.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { resolveResultRef } from "../store/result-refs.ts";
import { FilePeerInboxCollector } from "../store/peer-gc.ts";
import { FileSessionReader } from "../store/session-reader.ts";
import { listPeers } from "../tools/list-peers.ts";
import { messagePeer } from "../tools/message-peer.ts";
import { TOOLS } from "../tools/registry.ts";
import { createOwnerStatusWidget, type StatusWidgetController } from "../ui/index.ts";
import { registerAll as registerCommands } from "../adapters/pi-commands.ts";
import { createPiDefinitionSource } from "../adapters/pi-definition-source.ts";
import { PiNotifier } from "../adapters/pi-notifier.ts";
import { loadPiSettings } from "../adapters/pi-settings.ts";
import {
  registerAll as registerTools,
  type ToolCallInfo,
  type ToolRegistration,
} from "../adapters/pi-tools.ts";
import { join } from "node:path";
import type { TSchema } from "typebox";

// ---------------------------------------------------------------------------------------------
// What a root needs from pi and from the host

/** The part of pi's ExtensionAPI the roots use; the test fake implements exactly this. */
export type PiRootHost = Pick<
  ExtensionAPI,
  | "on"
  | "registerTool"
  | "getActiveTools"
  | "setActiveTools"
  | "getAllTools"
  | "registerCommand"
  | "sendMessage"
  | "sendUserMessage"
  | "appendEntry"
>;

/**
 * Everything a root takes from outside pi. `src/index.ts` fills the production values; tests pass
 * fakes (a FakeClock, a FakeHc per root, a temp agent dir).
 */
export interface RootDeps {
  /** The process environment (the Env adapter's frozen copy). */
  env: Env;
  clock: Clock;
  ids: IdGen;
  /** Defaults to the alerting logger described in the header. */
  logger?: Logger;
  trace?: TraceSink;
  /** The running package's version (R12). */
  pelegateVersion: string;
  /** Absolute path of pelegate's `src/index.ts`, passed to children as `--extension`. */
  extensionPath: string;
  /** Directory of the bundled agent definitions (`src/definitions/agents`). */
  bundledAgentsDir: string;
  /** Process uid, for the endpoint resolver's `/run/user/<uid>` fallback. */
  uid: number;
  /** pi's agent directory. */
  agentDir(): string;
  endpointFs: HcEndpointFs;
  /** Builds the hc client for a resolved endpoint. Closed by the root on shutdown. */
  hcClient(input: { endpoint: HcEndpoint; settings: Settings; logger: Logger }): HcBackend;
  /** Absolute pi path and directory checks for Delegation. */
  host: LaunchHost;
  /** The pi process's argv; the child reads its launch `--model` from it (D5). */
  argv: readonly string[];
  /** Overrides the double-load guard key (default: `ctx.sessionManager`). */
  runtimeKey?(ctx: ExtensionContext): object;
  /** Overrides the definition catalog (default: pi's definition source over the agent dir). */
  catalog?(input: CatalogInput): DefinitionCatalog;
}

export interface CatalogInput {
  agentDir: string;
  cwd: string;
  isProjectTrusted(): boolean;
  settings(): Settings;
  requiredTools(definition: AgentDefinition): readonly string[];
}

// ---------------------------------------------------------------------------------------------
// Double-load guard

const claimed = new WeakSet<object>();

/** Claims the runtime for this copy of pelegate; false when another copy already holds it. */
export function claimRuntime(key: object): boolean {
  if (claimed.has(key)) return false;
  claimed.add(key);
  return true;
}

export function releaseRuntime(key: object): void {
  claimed.delete(key);
}

export const defaultRuntimeKey = (ctx: ExtensionContext): object => ctx.sessionManager;

export const DOUBLE_LOAD_MESSAGE =
  "pelegate is loaded twice in this pi session (for example installed globally and also passed with --extension); the second copy stays inactive. Remove one of them to silence this notice.";

// ---------------------------------------------------------------------------------------------
// Logging

/** Errors go to `alert()`'s notifier; everything else is dropped (see the header). */
export function alertingLogger(notifier: () => Notifier | undefined): Logger {
  let inside = false;
  const error = (message: string, fields?: LogFields) => {
    const target = notifier();
    if (inside || target === undefined) return;
    inside = true;
    try {
      const detail = fields && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : "";
      target.alert(`pelegate: ${message}${detail}`, "error");
    } catch {
      // An alert that fails has nowhere left to go.
    } finally {
      inside = false;
    }
  };
  return { debug: () => undefined, info: () => undefined, warn: () => undefined, error };
}

const NO_TRACE: TraceSink = { emit: () => undefined };

// ---------------------------------------------------------------------------------------------
// hc

/** An HcBackend for a session whose endpoint could not be resolved: every call fails with why. */
export function unavailableHc(cause: HcError): HcBackend {
  const reject = () => Promise.reject(cause);
  return {
    hello: reject,
    serverStatus: reject,
    run: reject,
    get: reject,
    list: reject,
    kill: reject,
    rm: reject,
    label: reject,
    read: reject,
    interrupt: reject,
    subscribe: () => ({ close: () => undefined }),
    close: async () => undefined,
  };
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export interface Endpoint {
  endpoint?: HcEndpoint;
  hc: HcBackend;
  /** Cause and action when resolution failed. */
  problem?: string;
}

export function connectEndpoint(deps: RootDeps, settings: Settings, logger: Logger): Endpoint {
  try {
    const endpoint = resolveHcEndpoint(
      { env: deps.env, socketPathSetting: settings.hc.socketPath, uid: deps.uid },
      deps.endpointFs,
    );
    return { endpoint, hc: deps.hcClient({ endpoint, settings, logger }) };
  } catch (error) {
    const cause =
      (error as HcError).kind !== undefined
        ? (error as HcError)
        : hcError("io", `hc endpoint resolution failed: ${errorText(error)}`);
    return {
      hc: unavailableHc(cause),
      problem: `pelegate cannot reach herdr-core: ${cause.message}. Agents cannot be started until this is fixed; run /reload afterwards.`,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Data root (R18) and stores

export interface Stores {
  dataRoot: string;
  store: FileMailboxStore;
  evidence: FileEvidenceStore;
  sessions: FileSessionReader;
}

/** `<agentDir>/pelegate/{mailboxes,peers,evidence,locks}`; result refs resolve in `scopeId`. */
export function buildStores(input: {
  agentDir: string;
  scopeId: string;
  settings: () => Settings;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
}): Stores {
  const dataRoot = join(input.agentDir, "pelegate");
  const store = new FileMailboxStore({
    mailboxRoot: join(dataRoot, "mailboxes"),
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
    kinds: KINDS,
    settings: input.settings,
    clock: input.clock,
    logger: input.logger,
  });
  const evidence = new FileEvidenceStore({
    root: join(dataRoot, "evidence"),
    settings: input.settings,
    clock: input.clock,
    ids: input.ids,
    logger: input.logger,
    resultText: (ref) => {
      const found = resolveResultRef(store, input.scopeId, ref);
      if (!found) return undefined;
      return { text: found.record.text ?? "", createdAt: found.record.createdAt };
    },
  });
  const sessions = new FileSessionReader({ agentDir: input.agentDir, settings: input.settings });
  return { dataRoot, store, evidence, sessions };
}

// ---------------------------------------------------------------------------------------------
// Tool names (R15) and definitions (D2)

export const prefixed = (settings: Settings, name: string): string =>
  `${settings.tools.namePrefix}${name}`;

/**
 * The tools a child's definition policy may never remove: its own child tools, plus every owner
 * tool but the peer tools when the definition may delegate onward (D2). Definitions name tools
 * unprefixed; these are the registered (prefixed) names.
 */
export function requiredToolsFor(settings: Settings, definition: AgentDefinition): string[] {
  const own = CHILD_TOOLS.map((t) => prefixed(settings, t.name));
  if (!definitionDelegationEnabled(definition)) return own;
  const owner = TOOLS.filter((t) => !PEER_TOOL_NAMES.has(t.name));
  return [...own, ...owner.map((t) => prefixed(settings, t.name))];
}

/** Peers are top-level only (design section 6): a child never registers these tools. */
export const PEER_TOOL_NAMES: ReadonlySet<string> = new Set([listPeers.name, messagePeer.name]);

export function defaultCatalog(deps: RootDeps, input: CatalogInput): DefinitionCatalog {
  const source = createPiDefinitionSource({
    bundledRoot: deps.bundledAgentsDir,
    agentDir: input.agentDir,
    // Trust is pi's answer for this session's project; another cwd is not vouched for.
    isProjectTrusted: (cwd) => cwd === input.cwd && input.isProjectTrusted(),
    getSettings: input.settings,
  });
  return createDefinitionCatalog({
    source,
    parseFrontmatter: (content) => source.parseFrontmatter(content),
    getSettings: input.settings,
    extraGlobalRoots: () => source.legacyGlobalRoots(),
    loadContextFiles: (cwd) => source.loadContextFiles(cwd),
    requiredTools: input.requiredTools,
  });
}

// ---------------------------------------------------------------------------------------------
// Peers

/** A child's PeerService: peers are top-level only (design section 6). */
export function peersForChildren(): PeerService {
  const out = (): Promise<Outcome<never>> =>
    Promise.resolve(
      fail(
        "peers_unavailable",
        "Peer messaging is only available to a top-level pi session, not to a delegated agent.",
        "Report to your owner with notify_owner; your owner can message its peers.",
      ),
    );
  return { start: async () => undefined, stop: async () => undefined, list: out, message: out };
}

// ---------------------------------------------------------------------------------------------
// The owner side: what a top-level owner runs, and what a child below the depth limit runs too

export interface OwnerSideInput {
  common: CommonDeps;
  hc: HcBackend;
  stores: Stores;
  notifier: Notifier;
  catalog: DefinitionCatalog;
  deps: RootDeps;
  /** The current model as `provider/id`, inherited by fresh children (D1). */
  ownerModel(): string | undefined;
  retention: boolean;
  /** Top-level only: build the PeerService (else children's peers_unavailable stub). */
  peers?: { sessionName(): string | undefined };
}

export class OwnerSide {
  readonly coalescer: CoalescingNotifier;
  readonly delegation: Delegation;
  readonly messaging: MessagingServiceImpl;
  readonly status: StatusTrackerService;
  readonly recovery: RecoveryService;
  readonly inspection: AgentInspectionService;
  readonly retention: RetentionLifecycle | undefined;
  readonly peers: PeerService;
  readonly services: OwnerServices;
  readonly #notifier: Notifier;
  #handedIn = 0;
  #handedOut = 0;

  constructor(input: OwnerSideInput) {
    const { common, hc, stores, deps } = input;
    const { store, evidence, sessions } = stores;
    this.#notifier = input.notifier;
    // Count notices on both sides of the coalescer: the watcher marks a record processed when the
    // coalescer has it, before pi does, and a delegating child must not settle in that window.
    const inner = input.notifier;
    const outward: Notifier = {
      deliver: (notice) => {
        inner.deliver(notice);
        const merged = notice.details?.count;
        this.#handedOut += typeof merged === "number" ? merged : 1;
      },
      alert: (text, level) => inner.alert(text, level),
    };
    this.coalescer = new CoalescingNotifier({
      inner: outward,
      clock: common.clock,
      logger: common.logger,
      settings: () => common.settings,
    });
    const coalescer = this.coalescer;
    const notifier: Notifier = {
      deliver: (notice) => {
        coalescer.deliver(notice);
        this.#handedIn += 1;
      },
      alert: (text, level) => coalescer.alert(text, level),
    };
    this.status = new StatusTrackerService({ ...common, hc, store, sessions, notifier });
    this.delegation = new Delegation({
      ...common,
      hc,
      store,
      evidence,
      sessions,
      catalog: input.catalog,
      host: deps.host,
      ownerEnv: deps.env,
      extensionPath: deps.extensionPath,
      asLeaf,
      ownerModel: input.ownerModel,
    });
    this.messaging = new MessagingServiceImpl({ ...common, store, evidence, hc, notifier });
    this.recovery = new RecoveryService({
      ...common,
      hc,
      store,
      evidence,
      sessions,
      notifier,
      status: this.status,
    });
    this.inspection = new AgentInspectionService({
      ...common,
      hc,
      store,
      evidence,
      sessions,
      catalog: input.catalog,
      status: this.status,
    });
    this.retention = input.retention
      ? new RetentionLifecycle({ ...common, recovery: this.recovery, notifier })
      : undefined;
    this.peers = input.peers
      ? new PeerServiceImpl({
          ...common,
          hc,
          store,
          notifier,
          collector: new FilePeerInboxCollector({
            peersRoot: join(stores.dataRoot, "peers"),
            dataRoot: stores.dataRoot,
            store,
            settings: () => common.settings,
          }),
          sessionName: input.peers.sessionName,
        })
      : peersForChildren();
    this.services = {
      delegation: this.delegation,
      messaging: this.messaging,
      inspection: this.inspection,
      peers: this.peers,
    };
  }

  /**
   * Notices the services handed to the coalescer that have not reached pi yet. Relies on
   * `mergeNotices` recording `details.count` on a merged notice. TODO(coalescer-pending): P2.
   * Replace with a pending count on CoalescingNotifier itself.
   */
  pendingNotices(): number {
    return this.#handedIn - this.#handedOut;
  }

  /** session_start: recover, then the status tracker, the watcher and retention (R1-safe). */
  async start(signal: AbortSignal): Promise<void> {
    await this.coalescer.start();
    if (signal.aborted) return;
    const report = await this.recovery.recover(signal);
    for (const issue of report.issues) this.#notifier.alert(issue, "warning");
    if (signal.aborted) return;
    await this.status.start(signal);
    if (signal.aborted) return;
    await this.messaging.start(signal);
    if (signal.aborted) return;
    await this.retention?.start(signal);
    if (signal.aborted) return;
    await this.peers.start(signal);
  }

  /** Stops the services (not the coalescer; the caller stops it next). Idempotent. */
  async stopServices(): Promise<void> {
    await this.peers.stop();
    this.delegation.dispose();
    await this.retention?.stop();
    await this.messaging.stop();
    await this.status.stop();
  }
}

// ---------------------------------------------------------------------------------------------
// Per-session base shared by both roots

export interface SessionBase {
  key: object;
  agentDir: string;
  resolved: Resolved;
  logger: Logger;
  trace: TraceSink;
  notifier: PiNotifier;
  detachNotifier: () => void;
  link: Endpoint;
}

/** Loads settings, resolves hc and attaches the notifier; reports settings issues. */
/**
 * The PiNotifier and the logger that alerts through it. Built and attached in the factory: pi
 * snapshots handlers per event, so a notifier attached inside `session_start` would have no pi
 * context until the next event, and every alert raised while the session starts (settings issues,
 * an unreachable hc, a refused child contract, tool collisions) would be lost. Each session takes
 * the attached notifier; a later session on the same runtime gets a fresh one.
 * TODO(session-restart-context): P3. That fresh notifier (and the child's fresh ChildSession) has
 * no pi context until the next pi event; alerts until then go to the logger.
 */
export class NotifierSlot {
  readonly #pi: PiRootHost;
  readonly #deps: RootDeps;
  #next: AttachedNotifier | undefined;
  /** Settings the notifier reads; the session sets them once they are resolved. */
  settings: Settings = DEFAULTS;

  constructor(pi: PiRootHost, deps: RootDeps) {
    this.#pi = pi;
    this.#deps = deps;
    this.#next = this.#make();
  }

  take(): AttachedNotifier {
    const taken = this.#next ?? this.#make();
    this.#next = undefined;
    return taken;
  }

  #make(): AttachedNotifier {
    let notifier: PiNotifier | undefined;
    const logger = this.#deps.logger ?? alertingLogger(() => notifier);
    notifier = new PiNotifier({
      pi: this.#pi,
      clock: this.#deps.clock,
      logger,
      settings: () => this.settings,
    });
    return { notifier, logger, detach: notifier.attach() };
  }
}

export interface AttachedNotifier {
  notifier: PiNotifier;
  logger: Logger;
  detach: () => void;
}

/** Loads settings, resolves hc and takes the notifier; reports settings issues. */
export function openSession(
  slot: NotifierSlot,
  deps: RootDeps,
  ctx: ExtensionContext,
  key: object,
): SessionBase {
  const agentDir = deps.agentDir();
  const resolved = loadPiSettings({
    agentDir,
    cwd: ctx.cwd,
    isProjectTrusted: () => ctx.isProjectTrusted(),
  });
  slot.settings = resolved.settings;
  const { notifier, logger, detach } = slot.take();
  if (resolved.issues.length > 0)
    notifier.alert(
      `pelegate settings problems (each falls back to the next layer or the default):\n${resolved.issues
        .map((i) => `- ${i.key} (${i.layer}): ${i.message}`)
        .join("\n")}`,
      "warning",
    );
  const link = connectEndpoint(deps, resolved.settings, logger);
  if (link.problem !== undefined) notifier.alert(link.problem, "warning");
  return {
    key,
    agentDir,
    resolved,
    logger,
    trace: deps.trace ?? NO_TRACE,
    notifier,
    detachNotifier: detach,
    link,
  };
}

export const NOT_STARTED =
  "pelegate is not started in this session (session_start has not run or the session is shutting down); run /reload";

/** Registers tools with the R15 prefix and reports every collision. */
export function registerToolSet<C extends ToolContext>(
  pi: PiRootHost,
  defs: readonly ToolDef<TSchema, C>[],
  makeCtx: (info: ToolCallInfo) => C,
  gate: () => GateInput,
  settings: Settings,
  deps: RootDeps,
  notifier: Notifier,
): ToolRegistration {
  const registration = registerTools(pi, defs, makeCtx, gate, {
    namePrefix: settings.tools.namePrefix,
    ownSource: `pelegate (${deps.extensionPath})`,
  });
  for (const collision of registration.collisions) notifier.alert(collision.message, "warning");
  return registration;
}

export function registerCommandSet(
  pi: PiRootHost,
  makeCtx: () => CommandContext,
): readonly string[] {
  return registerCommands(pi, COMMANDS, () => makeCtx());
}

export const scopeOf = (identity: SelfIdentity): ToolScope => ({
  depth: identity.depth,
  isChild: identity.role === "child",
  insideHc: identity.terminalId !== undefined,
});

export const modelToken = (ctx: ExtensionContext | undefined): string | undefined =>
  ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;

// ---------------------------------------------------------------------------------------------
// The owner root

interface OwnerSession {
  base: SessionBase;
  identity: SelfIdentity;
  settings: Settings;
  side: OwnerSide;
  widget: StatusWidgetController;
  tools: ToolRegistration;
  abort: AbortController;
  started: Promise<void>;
  latestCtx: ExtensionContext;
}

/** Registers the owner root's handlers on `pi`. Nothing else happens until `session_start`. */
export function installOwnerRoot(pi: PiRootHost, deps: RootDeps): void {
  const slot = new NotifierSlot(pi, deps);
  let session: OwnerSession | undefined;
  let stopping: Promise<void> | undefined;

  const view = (): AgentView => {
    if (!session) throw new Error(NOT_STARTED);
    return session.side.status;
  };

  pi.on("session_start", async (_event, ctx) => {
    if (stopping) await stopping;
    if (session) return;
    const key = (deps.runtimeKey ?? defaultRuntimeKey)(ctx);
    if (!claimRuntime(key)) {
      ctx.ui.notify(DOUBLE_LOAD_MESSAGE, "warning");
      return;
    }
    const base = openSession(slot, deps, ctx, key);
    const settings = base.resolved.settings;
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionFile = ctx.sessionManager.getSessionFile();
    const identity: SelfIdentity = {
      role: "owner",
      sessionId,
      ...(sessionFile !== undefined ? { sessionFile } : {}),
      cwd: ctx.cwd,
      agentDir: base.agentDir,
      scopeId: sessionId,
      depth: 0,
      ...(base.link.endpoint?.callerTerminalId !== undefined
        ? { terminalId: base.link.endpoint.callerTerminalId }
        : {}),
    };
    const common: CommonDeps = {
      clock: deps.clock,
      ids: deps.ids,
      logger: base.logger,
      trace: base.trace,
      settings,
      identity,
      pelegateVersion: deps.pelegateVersion,
    };
    const stores = buildStores({
      agentDir: base.agentDir,
      scopeId: identity.scopeId,
      settings: () => settings,
      clock: deps.clock,
      ids: deps.ids,
      logger: base.logger,
    });
    const catalogInput: CatalogInput = {
      agentDir: base.agentDir,
      cwd: ctx.cwd,
      isProjectTrusted: () => ctx.isProjectTrusted(),
      settings: () => settings,
      requiredTools: (d) => requiredToolsFor(settings, d),
    };
    const catalog = (deps.catalog ?? ((i) => defaultCatalog(deps, i)))(catalogInput);
    let latestCtx = ctx;
    const side = new OwnerSide({
      common,
      hc: base.link.hc,
      stores,
      notifier: base.notifier,
      catalog,
      deps,
      ownerModel: () => modelToken(latestCtx),
      retention: true,
      peers: { sessionName: () => ctx.sessionManager.getSessionName() },
    });
    const scope = scopeOf(identity);
    const gate = (): GateInput => ({ settings, scope });
    const tools = registerToolSet(
      pi,
      TOOLS,
      (info) => {
        if (!session) throw new Error(NOT_STARTED);
        latestCtx = info.pi;
        session.latestCtx = info.pi;
        return {
          settings,
          services: side.services,
          scope,
          identity,
          clock: deps.clock,
          toolCallId: info.toolCallId,
        };
      },
      gate,
      settings,
      deps,
      base.notifier,
    );
    registerCommandSet(pi, () => ({
      settings,
      resolved: base.resolved,
      scope,
      identity,
      view: view(),
      ...(base.link.endpoint ? { endpoint: base.link.endpoint } : {}),
    }));
    // P4: settings are resolved; evaluate schemas and gates against them.
    tools.refresh();
    const widget = createOwnerStatusWidget({
      host: ctx.ui,
      view: side.status,
      clock: deps.clock,
      settings: () => settings.ui,
    });
    widget.start();
    widget.refresh();
    const abort = new AbortController();
    const started = side.start(abort.signal).catch((error: unknown) => {
      if (!abort.signal.aborted)
        base.notifier.alert(
          `pelegate could not start its background services: ${errorText(error)}. Check hc with /pelegate, then run /reload.`,
          "error",
        );
    });
    session = {
      base,
      identity,
      settings,
      side,
      widget,
      tools,
      abort,
      started,
      latestCtx,
    };
  });

  pi.on("session_shutdown", async () => {
    const current = session;
    if (!current) return;
    session = undefined;
    stopping = stopOwnerSession(current);
    await stopping;
    stopping = undefined;
  });
}

async function stopOwnerSession(s: OwnerSession): Promise<void> {
  try {
    s.abort.abort();
    await s.started;
    s.widget.dispose();
    await s.side.stopServices();
    await s.side.coalescer.stop();
    s.base.detachNotifier();
    await s.base.link.hc.close();
  } finally {
    releaseRuntime(s.base.key);
  }
}
