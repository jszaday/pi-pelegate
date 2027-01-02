// The child composition root (design section 3 steps 4 to 7). Runs when the PELEGATE_* contract is
// in the environment: verifies identity and runs the ChildRuntime, registers the child tools, and,
// when the owner's bootstrap puts this child below `delegation.maxAgentDepth`, the owner tools and
// the owner side as well, so it can delegate onward.
//
// Decisions:
// - The child's settings are the owner's bootstrap snapshot (A8): the ChildRuntime applies it in
//   `start`, and the store reads `runtime.effectiveSettings()`. The local files supply only `ui.*`.
// - Tools are registered in the runtime's `onSettings` callback: it runs once the snapshot is
//   applied and before the owner's request is injected, so the first turn already sees them. The
//   owner tools depend on the depth recorded in the owner's bootstrap, never on PELEGATE_DEPTH or
//   local settings (R19); the runtime refuses a PELEGATE_DEPTH that disagrees with it. What they may
//   start is the bootstrap's list too, never PELEGATE_ALLOWED_DEFINITIONS (`withOwnerLimits`).
// - The ChildSession adapter is built in the factory (it only registers pi handlers), before this
//   root's own `session_start` handler, so it has pi's context when the request is injected. pi
//   snapshots handlers per event, so one built inside `session_start` would miss that event.
// - A refused start takes delegate_agent and resume_agent out of the active set, and the runtime
//   refuses both if something activates them again.
// - `shouldDeferSettle` holds this child's result while one of its own children still has an
//   active request or an undelivered result (unprocessed, or processed but still in the notice
//   coalescer), so a delegating child answers only after its model has seen what came back.
// - `backgroundTasks` asks pi-bg (over `pi.events`, lazily at each settle) what still runs; without
//   pi-bg nothing is reported and settle behaves as before.
// - The adapter built in the factory gets the launch marker when pi's argv carries it (#367), so
//   the child's first request becomes pi's initial message and its turn is reported. An adapter
//   rebuilt later (after a /reload) gets none: pi sends no initial message then.
// - Whether this process records a trace is its owner's decision (docs/design-trace.md, section 5):
//   the bootstrap record is read before the recorder and the hc client are built, and local settings
//   that say otherwise do not count.
// - A child whose contract does not parse stays a plain pi session and says why.
// - Commands are registered for a child too; /pelegate shows its own children when it may delegate,
//   else its own identity view.
// - The child widget shows the identity line and, once this child may delegate and has agents,
//   their rows from its own status tracker (the same nested tree the owner widget draws).
// TODO(#50): P3 (see owner-root.ts NotifierSlot). The ChildSession adapter
// rebuilt for a restart on the same runtime also lacks pi's context until the next pi event.

import { CHILD_TOOLS } from "@jszaday/pelegate/child-tools/registry";
import { hasLaunchMarker, launchModel, PI_LAUNCH_MARKER } from "@jszaday/pelegate/core/launch-args";
import type {
  BackgroundTasks,
  ChildSession,
  Clock,
  Logger,
  SelfIdentity,
} from "@jszaday/pelegate/ports/runtime";
import type { AgentView } from "@jszaday/pelegate/ports/services";
import type {
  ChildToolContext,
  GateInput,
  OwnerServices,
  ToolDef,
  ToolScope,
} from "@jszaday/pelegate/ports/tool";
import type { Settings } from "@jszaday/pelegate/settings/schema";
import { ChildRuntime, type RetirementHost } from "@jszaday/pelegate/services/child-runtime";
import type { CommonDeps } from "@jszaday/pelegate/services/shared/deps";
import { fail } from "@jszaday/pelegate/services/shared/outcome";
import { COMMON_TOOLS } from "@jszaday/pelegate/tools/common-registry";
import { TOOLS } from "@jszaday/pelegate/tools/registry";
import { createChildStatusWidget, type StatusWidgetController } from "../ui/index.ts";
import {
  approvalToolsFromEnv,
  extraToolsFromEnv,
  parseChildIdentity,
} from "@jszaday/pelegate/adapters/env-reader";
import type { ProcessJournal } from "@jszaday/pelegate/store/journal-notifier";
import { ownerTraceSettings } from "@jszaday/pelegate/store/trace-root";
import { installLeftoverNotice, type NoticeHost } from "../adapters/pi-bg-leftovers.ts";
import { PiBgTasks } from "../adapters/pi-bg-tasks.ts";
import { PiChildSession, type PiChildSessionOptions } from "../adapters/pi-child-session.ts";
import { installToolApprovalGate } from "../adapters/pi-tool-approval.ts";
import { createProcessSignaler } from "@jszaday/pelegate/adapters/process-signal";
import type { ToolRegistration } from "../adapters/pi-tools.ts";
import type { TSchema } from "typebox";
import {
  buildStores,
  claimRuntime,
  defaultCatalog,
  defaultRuntimeKey,
  alertingLogger,
  boundedWait,
  hasOpenDelegations,
  ownerToolsAllowed,
  runSteps,
  startFailed,
  stayInactive,
  modelToken,
  NOT_STARTED,
  openSession,
  NotifierSlot,
  OwnerSide,
  PEER_TOOL_NAMES,
  peersForChildren,
  prefixed,
  registerCommandSet,
  alertTakeovers,
  registerToolSet,
  openProcessJournal,
  releaseRuntime,
  ownerToolsFor,
  requiredToolsFor,
  scopeOf,
  withOwnerLimits,
  type CatalogInput,
  type PiRootHost,
  type RootDeps,
  type SessionBase,
  type SessionStart,
} from "./owner-root.ts";

/** The child's pi session as the root needs it: the port plus teardown and pre-compaction events. */
export interface ChildSessionHandle extends ChildSession {
  /**
   * Detaches the session. `yieldLaunch` (#367): another live copy of the extension answers the
   * launch marker, so this one lets it through instead of answering it.
   */
  dispose(options?: { yieldLaunch?: boolean }): void;
  /** The pi events and calls the retirement policy uses; absent disables retirement. */
  retirement?: RetirementHost;
  /** Hidden notices to the model; absent sends none. */
  notices?: NoticeHost;
}

export interface ChildRootDeps extends RootDeps {
  /**
   * Builds the child session adapter (default: PiChildSession over `pi`). Called in the factory,
   * with the launch marker when the argv carries one (#367), and again without after a restart.
   */
  childSession?(pi: PiRootHost, options: PiChildSessionOptions): ChildSessionHandle;
  /** What still runs in this process (default: pi-bg over `pi.events`). */
  backgroundTasks?(pi: PiRootHost): BackgroundTasks;
}

/** Services a child at the depth limit hands its tools: every call says why it cannot delegate. */
function depthLimited(): OwnerServices {
  const out = async () =>
    fail(
      "depth_exceeded",
      "This agent is at the delegation depth limit, so it has no agents of its own.",
      "Do the work yourself, or report back to your owner with notify_owner.",
    );
  return {
    delegation: { delegate: out, resume: out, stop: out },
    messaging: {
      start: async () => undefined,
      stop: async () => undefined,
      steer: out,
      interrupt: out,
      reply: out,
      answerToolCall: out,
    },
    inspection: { listAgents: out, inspect: out, transcript: out, readEvidence: out },
    peers: peersForChildren(),
    status: {
      deferAttention: () =>
        fail(
          "depth_exceeded",
          "This agent is at the delegation depth limit, so it has no agents of its own.",
          "Do the work yourself, or report back to your owner with notify_owner.",
        ),
    },
  };
}

interface ChildParts {
  base?: SessionBase;
  journal?: ProcessJournal;
  runtime?: ChildRuntime;
  widget?: StatusWidgetController;
  abort?: AbortController;
  started?: Promise<void>;
  side?: OwnerSide;
  session?: ChildSessionHandle;
}

interface ChildSessionState {
  key: object;
  logger: Logger;
  parts: ChildParts;
  /** Set once the snapshot is applied (in `onSettings`). */
  settings?: Settings;
  tools?: ToolRegistration;
}

/** The wiring order, with the runtime stopped after the owner side and before the coalescer. */
async function closeChild(parts: ChildParts, key: object, logger: Logger, clock: Clock) {
  const { base, runtime, widget, abort, started, side, session, journal } = parts;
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
      ["stop the owner services", () => side?.stopServices()],
      ["stop the child runtime", () => runtime?.stop()],
      ["stop the notice coalescer", () => side?.coalescer.stop()],
      ["detach the pi notifier", () => base?.detachNotifier()],
      ["dispose the child session", () => session?.dispose()],
      ["close the hc client", () => base?.link.hc.close()],
      ["close the change journal", () => journal?.close()],
      ["close the trace recorder", () => base?.link.trace?.close()],
    ]);
  } finally {
    releaseRuntime(key);
  }
}

/** Registers the child root's handlers on `pi`. Nothing else happens until `session_start`. */
export function installChildRoot(pi: PiRootHost, deps: ChildRootDeps): void {
  const makeSession =
    deps.childSession ??
    ((host: PiRootHost, options: PiChildSessionOptions) => new PiChildSession(host, options));
  // Built before the session_start handler below; see the header.
  let childSession: ChildSessionHandle | undefined = makeSession(
    pi,
    hasLaunchMarker(deps.argv) ? { launchMarker: PI_LAUNCH_MARKER } : {},
  );
  const slot = new NotifierSlot(pi, deps);
  let state: ChildSessionState | undefined;
  let stopping: Promise<void> | undefined;

  // #235: approval-gated tools are known from the launch contract before the session starts, so the
  // gate is armed from the first call. It blocks every gated call while the runtime is not
  // running, and is not registered at all when no tool is gated.
  const gatedTools = approvalToolsFromEnv(deps.env);
  installToolApprovalGate(pi, gatedTools, () => state?.parts.runtime);

  // #472: at the first turn, not at start: pi awaits every session_start and before_agent_start
  // handler first, so tools registered there are present. Later ones cannot be waited for.
  const extraTools = extraToolsFromEnv(deps.env);
  // What the first turn lacked. The runtime sends it once, at this turn or a later one.
  let missing: string[] | undefined;
  if (extraTools.length > 0)
    pi.on("agent_start", () => {
      if (!missing) {
        const has = new Set(pi.getAllTools().map((tool) => tool.name));
        missing = extraTools.filter((name) => !has.has(name));
      }
      void state?.parts.runtime?.reportMissingTools(missing).catch((error: unknown) => {
        state?.logger.warn("child-root: missing piTools could not be reported", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });

  // #155: another source may have taken one of pelegate's tool names since the tools were registered.
  pi.on("agent_start", () => {
    const notifier = state?.parts.base?.notifier;
    if (state && notifier) alertTakeovers(state.tools, notifier);
  });

  pi.on("session_start", async (_event, ctx) => {
    if (stopping) await stopping;
    if (state) return;
    const key = (deps.runtimeKey ?? defaultRuntimeKey)(ctx);
    if (!claimRuntime(key)) {
      stayInactive(ctx, slot);
      childSession?.dispose({ yieldLaunch: true });
      childSession = undefined;
      return;
    }
    const parts: ChildParts = {};
    let logger: Logger = deps.logger ?? alertingLogger(() => undefined);
    try {
      const sessionFile = ctx.sessionManager.getSessionFile();
      const identify = (at: Pick<SessionStart, "agentDir" | "dataRoot" | "terminalId">) =>
        parseChildIdentity(deps.env, {
          sessionId: ctx.sessionManager.getSessionId(),
          ...(sessionFile !== undefined ? { sessionFile } : {}),
          cwd: ctx.cwd,
          agentDir: at.agentDir,
          dataRoot: at.dataRoot,
          ...(at.terminalId !== undefined ? { terminalId: at.terminalId } : {}),
        });
      const base = openSession(slot, deps, ctx, key, (start) => {
        const own = identify(start);
        if (!own.ok) return undefined; // reported below
        const { depth, terminalId, child } = own.value;
        const settings = ownerTraceSettings({
          dataRoot: start.dataRoot,
          mailbox: child.mailbox,
          runId: child.runId,
          settings: start.settings,
          clock: deps.clock,
        });
        return (
          settings && { role: "child", run: child.runId, depth, terminal: terminalId, settings }
        );
      });
      parts.base = base;
      logger = base.logger;
      const parsed = identify({
        agentDir: base.agentDir,
        dataRoot: base.dataRoot,
        ...(base.link.endpoint?.callerTerminalId !== undefined
          ? { terminalId: base.link.endpoint.callerTerminalId }
          : {}),
      });
      if (!parsed.ok) {
        base.notifier.alert(`${parsed.error.message} ${parsed.error.action}`, "error");
        await closeChild(parts, key, logger, deps.clock);
        return;
      }
      const identity = parsed.value;
      const session = (childSession ??= makeSession(pi, {}));
      parts.session = session;
      let runtime: ChildRuntime | undefined;
      const local = base.resolved.settings;
      const effective = (): Settings => runtime?.effectiveSettings() ?? local;
      const journal = openProcessJournal(deps, base, effective, identity.sessionId);
      parts.journal = journal;
      const stores = buildStores({
        dataRoot: base.dataRoot,
        agentDir: base.agentDir,
        scopeId: identity.scopeId,
        settings: effective,
        clock: deps.clock,
        ids: deps.ids,
        logger: base.logger,
        journal,
      });
      const common = (settings: Settings, self: SelfIdentity = identity): CommonDeps => ({
        clock: deps.clock,
        ids: deps.ids,
        logger: base.logger,
        trace: base.trace,
        settings,
        identity: self,
        pelegateVersion: deps.pelegateVersion,
      });
      const scope: ToolScope = scopeOf(identity);
      const expected = launchModel(deps.argv);
      const current: ChildSessionState = { key, logger, parts };

      runtime = new ChildRuntime({
        ...common(local),
        store: stores.store,
        evidence: stores.evidence,
        hc: base.link.hc,
        session,
        ...(expected !== undefined ? { expectedModel: () => expected } : {}),
        // The real path, so a symlinked directory is not reported as a mismatch (FM-56).
        realCwd: () => deps.endpointFs.realpath(ctx.cwd),
        ...(session.retirement ? { retirement: session.retirement } : {}),
        backgroundTasks: (deps.backgroundTasks ?? ((host) => new PiBgTasks(host.events)))(pi),
        sessions: stores.sessions,
        ownTools: () => [...(current.tools?.names ?? [])],
        shouldDeferSettle: () =>
          (parts.side?.coalescer.pending() ?? 0) > 0 || hasOpenDelegations(stores, identity),
        onSettings: (settings) => onSnapshot(settings),
        onRevoked: async (tool) => (await parts.side?.messaging.revokeBelow(tool)) ?? [],
      });
      const rt = runtime;
      parts.runtime = rt;

      const onSnapshot = (settings: Settings): void => {
        if (current.settings || state !== current) return;
        current.settings = settings;
        const bootstrap = stores.store.readBootstrap(identity.child!.mailbox);
        const gateResult = ownerToolsAllowed(bootstrap, settings);
        const limited = bootstrap ? withOwnerLimits(identity, bootstrap) : identity;
        const limitedScope = scopeOf(limited);
        if (gateResult.problem !== undefined) base.notifier.alert(gateResult.problem, "error");
        const delegates = gateResult.allowed;
        if (delegates) {
          const catalogInput: CatalogInput = {
            agentDir: base.agentDir,
            cwd: ctx.cwd,
            isProjectTrusted: base.projectTrusted,
            trustsProject: base.trustsProject,
            settings: () => settings,
            requiredTools: (d) => requiredToolsFor(settings, d),
            ownerTools: () => ownerToolsFor(settings, pi.getActiveTools(), gatedTools),
          };
          parts.side = new OwnerSide({
            common: common(settings, limited),
            hc: base.link.hc,
            stores,
            notifier: base.notifier,
            catalog: (deps.catalog ?? ((i) => defaultCatalog(deps, i)))(catalogInput),
            deps,
            signalProcess: createProcessSignaler(),
            trustsProject: base.trustsProject,
            // ChildSession.model() is `provider/id`, as pi's --model spells it (pi-child-session.ts).
            ownerModel: () => session.model()?.id ?? modelToken(ctx),
            retention: false,
            // This agent's approvals carry no more authority than it has (#403).
            ownAuthority: {
              mayRun: (tool) => {
                try {
                  return !gatedTools.includes(tool) && pi.getActiveTools().includes(tool);
                } catch {
                  return false; // Unknown: ask.
                }
              },
              granted: (tool) => rt.granted(tool),
              passUp: (call, signal) => rt.passUp(call, signal),
            },
          });
        }
        const owned = parts.side?.services ?? depthLimited();
        // A child whose context is retired may not start agents (#51); the runtime owns that state.
        const services = { ...owned, delegation: rt.gateDelegation(owned.delegation) };
        const defs = [
          ...CHILD_TOOLS,
          ...(COMMON_TOOLS as readonly ToolDef<TSchema, ChildToolContext>[]),
          ...(delegates
            ? (TOOLS as readonly ToolDef<TSchema, ChildToolContext>[]).filter(
                (t) => !PEER_TOOL_NAMES.has(t.name),
              )
            : []),
        ];
        const gate = (): GateInput => ({ settings, scope: limitedScope });
        current.tools = registerToolSet<ChildToolContext>(
          pi,
          defs,
          (info) => {
            if (state !== current) throw new Error(NOT_STARTED);
            return {
              settings,
              services,
              scope: limitedScope,
              identity: limited,
              clock: deps.clock,
              toolCallId: info.toolCallId,
              child: rt,
            };
          },
          gate,
          settings,
          deps,
          base.notifier,
        );
        current.tools.refresh();
        installLeftoverNotice(pi, deps.env.PI_BG_LEFTOVERS, identity.sessionId, session.notices); // #58
        parts.widget?.refresh();
      };

      // The tools were registered before the start was judged, and pi cannot unregister one. A
      // /reload activates them again.
      const withdrawStartingTools = (): void => {
        const { settings, tools } = current;
        if (!settings || !tools) return;
        const starting = new Set(
          ["delegate_agent", "resume_agent"]
            .map((name) => prefixed(settings, name))
            .filter((name) => tools.names.includes(name)),
        );
        pi.setActiveTools(pi.getActiveTools().filter((name) => !starting.has(name)));
      };

      const view = (): AgentView => {
        if (state !== current) throw new Error(NOT_STARTED);
        return parts.side?.status ?? rt.view;
      };
      registerCommandSet(pi, () => ({
        settings: current.settings ?? local,
        resolved: base.resolved,
        scope,
        identity,
        view: view(),
        ...(base.link.endpoint ? { endpoint: base.link.endpoint } : {}),
      }));
      const widget = createChildStatusWidget({
        host: ctx.ui,
        view: rt.view,
        clock: deps.clock,
        settings: () => effective().ui,
        subtree: () => parts.side?.status,
      });
      parts.widget = widget;
      widget.start();
      widget.refresh();
      const abort = new AbortController();
      parts.abort = abort;
      state = current;
      parts.started = (async () => {
        const startup = await rt.start(abort.signal);
        if (startup.status === "failed") {
          if (!abort.signal.aborted) {
            withdrawStartingTools();
            base.notifier.alert(`${startup.message} ${startup.action}`, "error");
          }
          return;
        }
        if (parts.side && !abort.signal.aborted) await parts.side.start(abort.signal);
      })().catch((error: unknown) => {
        if (!abort.signal.aborted)
          base.notifier.alert(
            `pelegate could not start this agent's runtime: ${error instanceof Error ? error.message : String(error)}. Ask the owner to stop this agent and start it again.`,
            "error",
          );
      });
    } catch (error) {
      state = undefined;
      if (parts.session) childSession = undefined;
      startFailed(ctx, logger, error);
      stopping = closeChild(parts, key, logger, deps.clock);
      await stopping;
      stopping = undefined;
    }
  });

  pi.on("session_shutdown", async () => {
    const current = state;
    if (!current) return;
    state = undefined;
    childSession = undefined;
    stopping = closeChild(current.parts, current.key, current.logger, deps.clock);
    await stopping;
    stopping = undefined;
  });
}
