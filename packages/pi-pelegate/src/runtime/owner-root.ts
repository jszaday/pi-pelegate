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
// - With `trace.enabled` each session has a recorder of its own (docs/design-trace.md), opened before
//   the hc client, which reports to it, and closed after it. An exit without `session_shutdown` is
//   covered by the recorder's own exit handler.
// - The default logger drops debug/info/warn and shows errors as a pi alert (re-entry guarded,
//   since the notifier logs when it has no context). TODO(#49): P3. No persistent log;
//   warnings are not visible anywhere. Current behavior: only errors reach the user.

import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { resolveHostIdentity } from "@jszaday/pelegate/adapters/host-identity";
import {
  createProcessJournal,
  type ProcessJournal,
} from "@jszaday/pelegate/store/journal-notifier";
import {
  hasTrustRequiringProjectResources,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { resolveHcEndpoint, type HcEndpointFs } from "@jszaday/pelegate/backend/hc-endpoint";
import { hcError } from "@jszaday/pelegate/backend/hc-rpc";
import { COMMANDS } from "../commands/registry.ts";
import { createDefinitionCatalog } from "@jszaday/pelegate/definitions/catalog";
import type {
  AgentDefinition,
  DefinitionCatalog,
  OwnerTools,
} from "@jszaday/pelegate/ports/definitions";
import type { HcBackend, HcEndpoint, HcError } from "@jszaday/pelegate/ports/hc";
import type {
  Clock,
  Env,
  IdGen,
  LogFields,
  Logger,
  Notifier,
  SelfIdentity,
} from "@jszaday/pelegate/ports/runtime";
import type { TraceSink } from "@jszaday/pelegate/ports/trace";
import type { TraceRecorder } from "@jszaday/pelegate/store/trace-recorder";
import {
  openTrace,
  type OpenTraceOptions,
  type TraceClock,
} from "@jszaday/pelegate/store/trace-root";
import type { AgentView } from "@jszaday/pelegate/ports/services";
import type {
  CommandContext,
  GateInput,
  ToolContext,
  ToolDef,
  ToolScope,
} from "@jszaday/pelegate/ports/tool";
import type { Resolved } from "@jszaday/pelegate/settings/resolve";
import { DEFAULTS, type Settings } from "@jszaday/pelegate/settings/schema";
import type { LaunchHost } from "@jszaday/pelegate/services/launch";
import type { CommonDeps } from "@jszaday/pelegate/services/shared/deps";
import { NO_TRACE } from "@jszaday/pelegate/services/shared/trace";
import { COMMON_TOOLS } from "@jszaday/pelegate/tools/common-registry";
import { TOOLS } from "@jszaday/pelegate/tools/registry";
import { createOwnerStatusWidget, type StatusWidgetController } from "../ui/index.ts";
import { resolveDataRoot } from "@jszaday/pelegate/adapters/env-reader";
import { registerAll as registerCommands } from "../adapters/pi-commands.ts";
import { createProcessSignaler } from "@jszaday/pelegate/adapters/process-signal";
import {
  ownTrust,
  projectTrust,
  untrustedProjectNotice,
} from "@jszaday/pelegate/adapters/project-trust";
import { createPiDefinitionSource } from "../adapters/pi-definition-source.ts";
import { PiNotifier } from "../adapters/pi-notifier.ts";
import { loadPiSettings } from "../adapters/pi-settings.ts";
import {
  registerAll as registerTools,
  type ToolCallInfo,
  type ToolRegistration,
} from "../adapters/pi-tools.ts";
import type { TSchema } from "typebox";
import {
  OwnerSide,
  boundedWait,
  buildStores,
  errorText,
  ownerToolsFor,
  requiredToolsFor,
  runSteps,
} from "@jszaday/pelegate/runtime/owner-side";

// The pi-free owner side lives in owner-side.ts; the names below stay importable from here.
export {
  OwnerSide,
  PEER_TOOL_NAMES,
  boundedWait,
  buildStores,
  deliveryClaimer,
  deliveryLockPath,
  hasOpenDelegations,
  ownerToolsAllowed,
  peersForChildren,
  prefixed,
  ownerToolsFor,
  requiredToolsFor,
  runSteps,
  withOwnerLimits,
  type OwnerSideInput,
  type Stores,
} from "@jszaday/pelegate/runtime/owner-side";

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
  /** Overrides the clocks of the trace recorder (default: the system's). */
  traceClock?: TraceClock;
  /** The running package's version (R12). */
  pelegateVersion: string;
  /** Absolute path of this extension's `src/index.ts`, passed to children as `--extension`. */
  extensionPath: string;
  /** Absolute path of pelegate's CLI entry (`@jszaday/pelegate/cli/main`), which a Claude child runs. */
  claudeMainPath: string;
  /** Directory of the bundled agent definitions (`src/definitions/agents`). */
  bundledAgentsDir: string;
  /** Process uid, for the endpoint resolver's `/run/user/<uid>` fallback. */
  uid: number;
  /** `process.platform`, for the endpoint resolver's socket path limit. */
  platform: NodeJS.Platform;
  /** pi's agent directory. */
  agentDir(): string;
  endpointFs: HcEndpointFs;
  /**
   * Builds the hc client for a resolved endpoint. Closed by the root on shutdown. `trace` is there
   * only when this session records.
   */
  hcClient(input: {
    endpoint: HcEndpoint;
    settings: Settings;
    logger: Logger;
    trace?: TraceSink;
  }): HcBackend;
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
  /** Whether the project in `cwd` is trusted, this session's own or another. */
  trustsProject(cwd: string): boolean;
  settings(): Settings;
  requiredTools(definition: AgentDefinition): readonly string[];
  ownerTools(): OwnerTools;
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

export interface Endpoint {
  endpoint?: HcEndpoint;
  hc: HcBackend;
  /** The session's recorder, when it records; the root closes it after `hc`. */
  trace?: TraceRecorder;
  /** Cause and action when resolution failed. */
  problem?: string;
}

export function connectEndpoint(
  deps: RootDeps,
  settings: Settings,
  logger: Logger,
  record: (terminalId: string | undefined) => TraceRecorder | undefined,
): Endpoint {
  let trace: { trace?: TraceRecorder } | undefined;
  const open = (terminalId?: string) => {
    const recorder = record(terminalId);
    return (trace = recorder ? { trace: recorder } : {});
  };
  try {
    const endpoint = resolveHcEndpoint(
      {
        env: deps.env,
        socketPathSetting: settings.hc.socketPath,
        uid: deps.uid,
        platform: deps.platform,
      },
      deps.endpointFs,
    );
    const sink = open(endpoint.callerTerminalId);
    return { endpoint, hc: deps.hcClient({ endpoint, settings, logger, ...sink }), ...sink };
  } catch (error) {
    const cause =
      (error as HcError).kind !== undefined
        ? (error as HcError)
        : hcError("io", `hc endpoint resolution failed: ${errorText(error)}`);
    return {
      hc: unavailableHc(cause),
      ...(trace ?? open()),
      problem: `pelegate cannot reach herdr-core: ${cause.message}. Agents cannot be started until this is fixed; run /reload afterwards.`,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// The pi definition catalog (the data root, stores, tool names and owner side moved to owner-side.ts)

export function defaultCatalog(deps: RootDeps, input: CatalogInput): DefinitionCatalog {
  const source = createPiDefinitionSource({
    bundledRoot: deps.bundledAgentsDir,
    agentDir: input.agentDir,
    // Another cwd's definitions are never loaded.
    isProjectTrusted: (cwd) => cwd === input.cwd && input.isProjectTrusted(),
    trustsSkills: (cwd) => input.trustsProject(cwd),
    getSettings: input.settings,
  });
  return createDefinitionCatalog({
    source,
    parseFrontmatter: (content) => source.parseFrontmatter(content),
    getSettings: input.settings,
    extraGlobalRoots: () => source.legacyGlobalRoots(),
    loadContextFiles: (cwd) => source.loadContextFiles(cwd),
    requiredTools: input.requiredTools,
    ownerTools: input.ownerTools,
    notices: (cwd) => {
      const notice =
        cwd === input.cwd ? untrustedProjectNotice(cwd, input.isProjectTrusted()) : undefined;
      return notice === undefined ? [] : [notice];
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Per-session base shared by both roots

export interface SessionBase {
  key: object;
  agentDir: string;
  /** Root of pelegate's state: `PELEGATE_DATA_DIR`, else `<agentDir>/pelegate`. */
  dataRoot: string;
  resolved: Resolved;
  logger: Logger;
  trace: TraceSink;
  notifier: PiNotifier;
  /** Whether this session trusts its own project (adapters/project-trust.ts). */
  projectTrusted(): boolean;
  /** Whether it trusts the folder a child is to run in. */
  trustsProject(cwd: string): boolean;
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

/** What a session knows about itself before it resolves hc. */
export interface SessionStart {
  agentDir: string;
  dataRoot: string;
  settings: Settings;
  /** The endpoint resolver's trusted terminal; absent outside hc. */
  terminalId?: string;
}

/** Whose settings decide about recording, and what the head of the files says about the process. */
export type RecordAs = Pick<OpenTraceOptions, "role" | "run" | "depth" | "terminal"> & {
  settings: Settings;
};

/** Loads settings, resolves hc and takes the notifier; reports settings issues. */
export function openSession(
  slot: NotifierSlot,
  deps: RootDeps,
  ctx: ExtensionContext,
  key: object,
  /** Undefined: this session does not record, whatever the settings say. */
  recordAs: (start: SessionStart) => RecordAs | undefined = ({ settings }) => ({
    role: "owner",
    settings,
  }),
): SessionBase {
  const agentDir = deps.agentDir();
  const dataRoot = resolveDataRoot(deps.env, agentDir, { home: homedir(), cwd: ctx.cwd });
  const projectTrusted = ownTrust({
    agentDir,
    cwd: ctx.cwd,
    argv: deps.argv,
    // Asked now: files that appear later were not there when pi decided.
    asks: hasTrustRequiringProjectResources(ctx.cwd),
    says: () => ctx.isProjectTrusted(),
  });
  const trustsProject = projectTrust({
    agentDir,
    cwd: ctx.cwd,
    own: projectTrusted,
    refuses: () => !ctx.isProjectTrusted(),
  });
  const resolved = loadPiSettings({ agentDir, cwd: ctx.cwd, isProjectTrusted: projectTrusted });
  slot.settings = resolved.settings;
  const { notifier, logger, detach } = slot.take();
  let link: Endpoint | undefined;
  try {
    if (resolved.issues.length > 0)
      notifier.alert(
        `pelegate settings problems (each falls back to the next layer or the default):\n${resolved.issues
          .map((i) => `- ${i.key} (${i.layer}): ${i.message}`)
          .join("\n")}`,
        "warning",
      );
    const { traceClock } = deps;
    link = connectEndpoint(deps, resolved.settings, logger, (terminalId) => {
      const as = recordAs({
        agentDir,
        dataRoot,
        settings: resolved.settings,
        ...(terminalId === undefined ? {} : { terminalId }),
      });
      if (as === undefined) return undefined;
      const { settings, ...head } = as;
      return openTrace({
        ...head,
        dataRoot,
        settings: () => settings,
        clock: deps.clock,
        logger,
        hostId: () => {
          const host = resolveHostIdentity(deps.env, hostname(), homedir());
          return host.ok ? host.hostId : undefined;
        },
        ...(traceClock ? { traceClock } : {}),
      });
    });
    if (link.problem !== undefined) notifier.alert(link.problem, "warning");
    return {
      key,
      agentDir,
      dataRoot,
      resolved,
      projectTrusted,
      trustsProject,
      logger,
      trace: link.trace ?? NO_TRACE,
      notifier,
      detachNotifier: detach,
      link,
    };
  } catch (error) {
    // The caller never sees the base, so nothing else could detach this notifier or end the recording.
    detach();
    link?.trace?.close();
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

/**
 * Warns about pelegate tool names another source took over since registration (#155). Roots call
 * it from their install-time `agent_start` handler, so nothing outlives `session_shutdown`.
 */
export function alertTakeovers(tools: ToolRegistration | undefined, notifier: Notifier): void {
  for (const takeover of tools?.recheck() ?? []) notifier.alert(takeover.message, "warning");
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
  journal?: ProcessJournal;
  side?: OwnerSide;
  widget?: StatusWidgetController;
  abort?: AbortController;
  started?: Promise<void>;
}

/**
 * The change journal this process writes to: one notifier shared by every store the root builds.
 * Closed last, after the stores stop writing.
 */
export function openProcessJournal(
  deps: RootDeps,
  base: SessionBase,
  settings: () => Settings,
  sessionId: string,
): ProcessJournal {
  return createProcessJournal({
    dataRoot: base.dataRoot,
    settings,
    clock: deps.clock,
    logger: base.logger,
    host: () => {
      const name = hostname();
      const host = resolveHostIdentity(deps.env, name, homedir());
      return host.ok ? { ok: true, hostId: host.hostId, hostname: name } : host;
    },
    runId: randomUUID,
    pid: process.pid,
    sessionId,
    version: deps.pelegateVersion,
  });
}

/** The wiring order: background start, widget, services, coalescer, notifier, hc, journal, trace, claim. */
async function closeOwner(parts: OwnerParts, key: object, logger: Logger, clock: Clock) {
  const { base, side, widget, abort, started, journal } = parts;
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
      ["close the change journal", () => journal?.close()],
      ["close the trace recorder", () => base?.link.trace?.close()],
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
  tools: ToolRegistration;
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
  pi.on("agent_start", (event, ctx) => {
    activityChanged(event, ctx);
    // #155: another source may have taken one of pelegate's tool names since session_start.
    const notifier = session?.parts.base?.notifier;
    if (session && notifier) alertTakeovers(session.tools, notifier);
  });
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
        dataRoot: base.dataRoot,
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
      const journal = openProcessJournal(deps, base, () => settings, sessionId);
      parts.journal = journal;
      const stores = buildStores({
        dataRoot: base.dataRoot,
        agentDir: base.agentDir,
        scopeId: identity.scopeId,
        settings: () => settings,
        clock: deps.clock,
        ids: deps.ids,
        logger: base.logger,
        journal,
      });
      const notice = untrustedProjectNotice(ctx.cwd, base.projectTrusted());
      if (notice !== undefined) base.notifier.alert(notice, "warning");
      const catalogInput: CatalogInput = {
        agentDir: base.agentDir,
        cwd: ctx.cwd,
        isProjectTrusted: base.projectTrusted,
        trustsProject: base.trustsProject,
        settings: () => settings,
        requiredTools: (d) => requiredToolsFor(settings, d),
        // A top-level session has no owner, so none of its tools is behind approval.
        ownerTools: () => ownerToolsFor(settings, pi.getActiveTools(), []),
      };
      const catalog = (deps.catalog ?? ((i) => defaultCatalog(deps, i)))(catalogInput);
      const side = new OwnerSide({
        common,
        hc: base.link.hc,
        stores,
        notifier: base.notifier,
        catalog,
        deps,
        signalProcess: createProcessSignaler(),
        trustsProject: base.trustsProject,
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
      session = { key, logger, parts, side, tools };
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
