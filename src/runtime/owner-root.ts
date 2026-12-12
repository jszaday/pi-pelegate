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
//   since the notifier logs when it has no context). TODO(#49): P3. No persistent log;
//   warnings are not visible anywhere. Current behavior: only errors reach the user.

import { createHash } from "node:crypto";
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
import { claimProcessLock, ProcessLockOccupiedError } from "../store/lock.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { resolveResultRef } from "../store/result-refs.ts";
import { FilePeerInboxCollector } from "../store/peer-gc.ts";
import { FileSessionReader } from "../store/session-reader.ts";
import { listPeers } from "../tools/list-peers.ts";
import { messagePeer } from "../tools/message-peer.ts";
import { COMMON_TOOLS } from "../tools/common-registry.ts";
import { TOOLS } from "../tools/registry.ts";
import { createOwnerStatusWidget, type StatusWidgetController } from "../ui/index.ts";
import { createProcessSignaler } from "../adapters/process-signal.ts";
import { registerAll as registerCommands } from "../adapters/pi-commands.ts";
import { createPiDefinitionSource } from "../adapters/pi-definition-source.ts";
import { PiNotifier } from "../adapters/pi-notifier.ts";
import { loadPiSettings } from "../adapters/pi-settings.ts";
import {
  registerAll as registerTools,
  type ToolCallInfo,
  type ToolRegistration,
} from "../adapters/pi-tools.ts";
import { dirname, join } from "node:path";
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
  | "events"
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
  /**
   * Absolute pi path and directory checks for Delegation. `realpath`, when present, lets the owner
   * verify the directory a child echoes at startup; without it that check is skipped.
   */
  host: LaunchHost & { realpath?(path: string, signal?: AbortSignal): Promise<string | undefined> };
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
  const own = [...CHILD_TOOLS, ...COMMON_TOOLS].map((t) => prefixed(settings, t.name));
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

// TODO(#44): P3. A crashed holder's `delivery-<sha>` lock directory stays when its mailbox is collected before the next claim (bounded by crashes). Act when locks/ growth is observed, or when a locks sweep is added for assignment locks too.
export function deliveryLockPath(locksDir: string, mailbox: string): string {
  return join(locksDir, `delivery-${createHash("sha256").update(mailbox).digest("hex")}`);
}

/**
 * The cross-process delivery lock of the owner watcher: one lock directory per mailbox under
 * `locksDir`, so two pi processes on one owner session id deliver a record once. Returns
 * undefined while another process holds it (the watcher retries); any other failure throws with
 * its cause and the action.
 */
export function deliveryClaimer(locksDir: string): (mailbox: string) => (() => void) | undefined {
  return (mailbox) => {
    const path = deliveryLockPath(locksDir, mailbox);
    try {
      return claimProcessLock(path, { name: "owner delivery" });
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError) return undefined;
      const cause = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Cannot take the delivery lock for mailbox ${mailbox} at ${path}: ${cause}. ` +
          `Check that ${locksDir} is writable and remove a stale lock directory there if the holder is gone; deliveries to this owner pause until then.`,
        { cause: error },
      );
    }
  };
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
  /** pi's own idleness, for the widget header when this terminal reports no OSC 7501 status. */
  localIdle?: () => boolean | undefined;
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
  readonly #logger: Logger;

  constructor(input: OwnerSideInput) {
    const { common, hc, stores, deps } = input;
    this.#logger = common.logger;
    const { store, evidence, sessions } = stores;
    this.#notifier = input.notifier;
    this.coalescer = new CoalescingNotifier({
      inner: input.notifier,
      clock: common.clock,
      logger: common.logger,
      settings: () => common.settings,
    });
    const notifier = this.coalescer;
    const signalProcess = createProcessSignaler();
    this.delegation = new Delegation({
      ...common,
      hc,
      store,
      evidence,
      sessions,
      catalog: input.catalog,
      host: deps.host,
      ...(deps.host.realpath
        ? { realpath: (path: string, signal?: AbortSignal) => deps.host.realpath!(path, signal) }
        : {}),
      signalProcess,
      ownerEnv: deps.env,
      extensionPath: deps.extensionPath,
      claudeRuntime: {
        nodePath: process.execPath,
        mainPath: join(dirname(deps.extensionPath), "cli", "main.ts"),
      },
      asLeaf,
      ownerModel: input.ownerModel,
    });
    const delegation = this.delegation;
    this.status = new StatusTrackerService({
      ...common,
      hc,
      store,
      sessions,
      notifier,
      closeFinished: (label, runId, signal) => delegation.closeAfterResult(label, runId, signal),
      ...(input.localIdle ? { localIdle: input.localIdle } : {}),
    });
    this.messaging = new MessagingServiceImpl({
      ...common,
      store,
      evidence,
      hc,
      notifier,
      claimDelivery: deliveryClaimer(join(stores.dataRoot, "locks")),
    });
    this.recovery = new RecoveryService({
      ...common,
      signalProcess,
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
    await runSteps(this.#logger, [
      ["stop the peers", () => this.peers.stop()],
      ["dispose the delegation", () => this.delegation.dispose()],
      ["stop retention", () => this.retention?.stop()],
      ["stop messaging", () => this.messaging.stop()],
      ["stop the status tracker", () => this.status.stop()],
    ]);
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
 * TODO(#50): P3. That fresh notifier (and the child's fresh ChildSession) has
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
  try {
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
  } catch (error) {
    // The caller never sees the base, so nothing else could detach this notifier.
    detach();
    throw error;
  }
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
// Fail-safe start and stop, shared by both roots

/**
 * Waits for the background start to unwind after its abort, at most `runtime.shutdownTimeoutMs`.
 * On expiry it alerts with the cause and the action and returns, so teardown always goes on: a
 * start stuck in an hc call that ignores the abort must not keep the session from closing.
 */
export async function boundedWait(
  started: Promise<void>,
  clock: Clock,
  settings: Settings,
  logger: Logger,
): Promise<void> {
  const timer = new AbortController();
  let finished = false;
  const done = started.then(() => {
    finished = true;
  });
  const limit = settings.runtime.shutdownTimeoutMs;
  const timeout = clock.sleep(limit, timer.signal).catch(() => undefined);
  await Promise.race([done, timeout]);
  timer.abort();
  if (!finished)
    logger.error(
      `shutdown: the background start was still running after runtime.shutdownTimeoutMs (${limit} ms), probably stuck in an hc call; shutting down without it. If this repeats, check that herdr-core is responsive or raise runtime.shutdownTimeoutMs.`,
    );
}

/**
 * Runs teardown steps in order; a step that throws or rejects is logged and the rest still run,
 * so one failing service never leaves the hc client open or the runtime claimed.
 */
export async function runSteps(
  logger: Logger,
  steps: readonly (readonly [string, () => unknown])[],
): Promise<void> {
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (error) {
      logger.error(`shutdown: ${name} failed; continuing with the remaining steps`, {
        error: errorText(error),
      });
    }
  }
}

/** Tells the user a session could not start, with the cause and what to do. */
export function startFailed(ctx: ExtensionContext, logger: Logger, error: unknown): void {
  const text = `pelegate could not start in this session: ${errorText(error)}. Its tools answer "not started"; run /reload to try again, and report this message if it repeats.`;
  logger.error(text);
  try {
    ctx.ui.notify(text, "error");
  } catch {
    // The log line above is all that is left.
  }
}

/** A second copy of pelegate in this runtime: say so and drop this copy's pi handlers. */
export function stayInactive(ctx: ExtensionContext, slot: NotifierSlot): void {
  slot.take().detach();
  ctx.ui.notify(DOUBLE_LOAD_MESSAGE, "warning");
}

// ---------------------------------------------------------------------------------------------
// The owner root

/** What an owner session built; a start that failed part way has only some of it. */
interface OwnerParts {
  base?: SessionBase;
  side?: OwnerSide;
  widget?: StatusWidgetController;
  abort?: AbortController;
  started?: Promise<void>;
}

/** The wiring order: background start, widget, services, coalescer, notifier, hc, claim. */
async function closeOwner(parts: OwnerParts, key: object, logger: Logger, clock: Clock) {
  const { base, side, widget, abort, started } = parts;
  try {
    await runSteps(logger, [
      ["abort the background start", () => abort?.abort()],
      [
        "wait for the background start",
        async () => {
          if (started && base) await boundedWait(started, clock, base.resolved.settings, logger);
        },
      ],
      ["dispose the widget", () => widget?.dispose()],
      ["stop the services", () => side?.stopServices()],
      ["stop the notice coalescer", () => side?.coalescer.stop()],
      ["detach the pi notifier", () => base?.detachNotifier()],
      ["close the hc client", () => base?.link.hc.close()],
    ]);
  } finally {
    releaseRuntime(key);
  }
}

interface OwnerSession {
  key: object;
  logger: Logger;
  parts: OwnerParts;
  side: OwnerSide;
}

/**
 * Registers the owner root's handlers on `pi`. Nothing else happens until `session_start`.
 * The latest pi context (for the inherited model, D1) is refreshed on every turn and model
 * change as well as on each tool call (F3).
 */
export function installOwnerRoot(pi: PiRootHost, deps: RootDeps): void {
  const slot = new NotifierSlot(pi, deps);
  let session: OwnerSession | undefined;
  let stopping: Promise<void> | undefined;
  let latestCtx: ExtensionContext | undefined;
  const capture = (_event: unknown, ctx: ExtensionContext) => {
    if (session) latestCtx = ctx;
  };
  pi.on("turn_start", capture);
  pi.on("model_select", capture);
  // The header's own activity falls back to pi's idleness (StatusTracker.localActivity): redraw
  // when a run starts or ends.
  const activityChanged = (_event: unknown, ctx: ExtensionContext) => {
    if (!session) return;
    latestCtx = ctx;
    session.side.status.localActivityChanged();
  };
  pi.on("agent_start", activityChanged);
  pi.on("agent_end", activityChanged);

  const view = (): AgentView => {
    if (!session) throw new Error(NOT_STARTED);
    return session.side.status;
  };

  pi.on("session_start", async (_event, ctx) => {
    if (stopping) await stopping;
    if (session) return;
    const key = (deps.runtimeKey ?? defaultRuntimeKey)(ctx);
    if (!claimRuntime(key)) {
      stayInactive(ctx, slot);
      return;
    }
    const parts: OwnerParts = {};
    let logger: Logger = deps.logger ?? alertingLogger(() => undefined);
    try {
      const base = openSession(slot, deps, ctx, key);
      parts.base = base;
      logger = base.logger;
      latestCtx = ctx;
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
      const side = new OwnerSide({
        common,
        hc: base.link.hc,
        stores,
        notifier: base.notifier,
        catalog,
        deps,
        ownerModel: () => modelToken(latestCtx ?? ctx),
        retention: true,
        peers: { sessionName: () => ctx.sessionManager.getSessionName() },
        localIdle: () => {
          try {
            return (latestCtx ?? ctx).isIdle();
          } catch {
            // A stale context after a reload: unknown, not a crash in a redraw.
            return undefined;
          }
        },
      });
      parts.side = side;
      const scope = scopeOf(identity);
      const gate = (): GateInput => ({ settings, scope });
      const tools = registerToolSet(
        pi,
        [...TOOLS, ...COMMON_TOOLS],
        (info) => {
          if (!session || session.side !== side) throw new Error(NOT_STARTED);
          latestCtx = info.pi;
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
      parts.widget = widget;
      widget.start();
      widget.refresh();
      const abort = new AbortController();
      parts.abort = abort;
      parts.started = side.start(abort.signal).catch((error: unknown) => {
        if (!abort.signal.aborted)
          base.notifier.alert(
            `pelegate could not start its background services: ${errorText(error)}. Check hc with /pelegate, then run /reload.`,
            "error",
          );
      });
      session = { key, logger, parts, side };
    } catch (error) {
      latestCtx = undefined;
      startFailed(ctx, logger, error);
      stopping = closeOwner(parts, key, logger, deps.clock);
      await stopping;
      stopping = undefined;
    }
  });

  pi.on("session_shutdown", async () => {
    const current = session;
    if (!current) return;
    session = undefined;
    latestCtx = undefined;
    stopping = closeOwner(current.parts, current.key, current.logger, deps.clock);
    await stopping;
    stopping = undefined;
  });
}
