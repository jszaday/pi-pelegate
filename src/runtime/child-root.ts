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
//   local settings (R19); the runtime refuses a PELEGATE_DEPTH that disagrees with it.
// - The ChildSession adapter is built in the factory (it only registers pi handlers), before this
//   root's own `session_start` handler, so it has pi's context when the request is injected. pi
//   snapshots handlers per event, so one built inside `session_start` would miss that event.
// - `shouldDeferSettle` holds this child's result while one of its own children still has an
//   active request or an undelivered result (unprocessed, or processed but still in the notice
//   coalescer), so a delegating child answers only after its model has seen what came back.
// - A child whose contract does not parse stays a plain pi session and says why.
// - Commands are registered for a child too; /pelegate shows its own children when it may delegate,
//   else its own identity view.
// TODO(child-owner-widget): P3. A delegating child shows only the child (identity) widget, not a
// row per grandchild; both widgets share the "pelegate" key. Current behavior: /pelegate lists them.
// TODO(session-restart-context): P3 (see owner-root.ts NotifierSlot). The ChildSession adapter
// rebuilt for a restart on the same runtime also lacks pi's context until the next pi event.

import { CHILD_TOOLS } from "../child-tools/registry.ts";
import type { ChildSession, SelfIdentity, Unsubscribe } from "../ports/runtime.ts";
import type { AgentView } from "../ports/services.ts";
import type {
  ChildToolContext,
  GateInput,
  OwnerServices,
  ToolDef,
  ToolScope,
} from "../ports/tool.ts";
import type { Settings } from "../settings/schema.ts";
import { ChildRuntime } from "../services/child-runtime.ts";
import type { CommonDeps } from "../services/shared/deps.ts";
import { fail } from "../services/shared/outcome.ts";
import { listOwnedAgents } from "../services/shared/owned-agents.ts";
import { TOOLS } from "../tools/registry.ts";
import { createChildStatusWidget, type StatusWidgetController } from "../ui/index.ts";
import { parseChildIdentity } from "../adapters/env-reader.ts";
import { PiChildSession } from "../adapters/pi-child-session.ts";
import type { ToolRegistration } from "../adapters/pi-tools.ts";
import type { TSchema } from "typebox";
import {
  buildStores,
  claimRuntime,
  defaultCatalog,
  defaultRuntimeKey,
  DOUBLE_LOAD_MESSAGE,
  modelToken,
  NOT_STARTED,
  openSession,
  NotifierSlot,
  OwnerSide,
  PEER_TOOL_NAMES,
  peersForChildren,
  registerCommandSet,
  registerToolSet,
  releaseRuntime,
  requiredToolsFor,
  scopeOf,
  type CatalogInput,
  type PiRootHost,
  type RootDeps,
  type SessionBase,
  type Stores,
} from "./owner-root.ts";

/** The child's pi session as the root needs it: the port plus teardown and pre-compaction events. */
export interface ChildSessionHandle extends ChildSession {
  dispose(): void;
  onCompaction?(listener: (reason: "threshold" | "overflow") => void): Unsubscribe;
}

export interface ChildRootDeps extends RootDeps {
  /** Builds the child session adapter (default: PiChildSession over `pi`). Called in the factory. */
  childSession?(pi: PiRootHost): ChildSessionHandle;
}

const LIVE = new Set(["starting", "accepted", "running", "awaiting-owner"]);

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
    },
    inspection: { listAgents: out, inspect: out, transcript: out, readEvidence: out },
    peers: peersForChildren(),
  };
}

/** `--model <token>` or `--model=<token>` in the launch argv (D5); the last one wins, as in pi. */
export function launchModel(argv: readonly string[]): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--model" && i + 1 < argv.length) found = argv[i + 1];
    else if (arg.startsWith("--model=")) found = arg.slice("--model=".length);
  }
  return found;
}

/** True while an agent this child launched is still working or its result is not yet delivered. */
export function hasOpenDelegations(
  stores: Pick<Stores, "store">,
  identity: Pick<SelfIdentity, "scopeId" | "sessionId">,
): boolean {
  const { store } = stores;
  return listOwnedAgents(store, identity).entries.some(
    (entry) =>
      (entry.state.activeRequestId !== undefined && LIVE.has(entry.state.lifecycle)) ||
      store
        .list(entry.mailbox, ["result"])
        .some((r) => !store.isProcessed(entry.mailbox, "owner", r.record.id)),
  );
}

interface ChildSessionState {
  base: SessionBase;
  identity: SelfIdentity;
  runtime: ChildRuntime;
  stores: Stores;
  widget: StatusWidgetController;
  abort: AbortController;
  started: Promise<void>;
  /** Set once the snapshot is applied (in `onSettings`). */
  settings?: Settings;
  side?: OwnerSide;
  tools?: ToolRegistration;
}

/** Registers the child root's handlers on `pi`. Nothing else happens until `session_start`. */
export function installChildRoot(pi: PiRootHost, deps: ChildRootDeps): void {
  const makeSession = deps.childSession ?? ((host: PiRootHost) => new PiChildSession(host));
  // Built before the session_start handler below; see the header.
  let childSession: ChildSessionHandle | undefined = makeSession(pi);
  const slot = new NotifierSlot(pi, deps);
  let state: ChildSessionState | undefined;
  let stopping: Promise<void> | undefined;

  pi.on("session_start", async (_event, ctx) => {
    if (stopping) await stopping;
    if (state) return;
    const key = (deps.runtimeKey ?? defaultRuntimeKey)(ctx);
    if (!claimRuntime(key)) {
      ctx.ui.notify(DOUBLE_LOAD_MESSAGE, "warning");
      return;
    }
    const base = openSession(slot, deps, ctx, key);
    const sessionFile = ctx.sessionManager.getSessionFile();
    const parsed = parseChildIdentity(deps.env, {
      sessionId: ctx.sessionManager.getSessionId(),
      ...(sessionFile !== undefined ? { sessionFile } : {}),
      cwd: ctx.cwd,
      agentDir: base.agentDir,
      ...(base.link.endpoint?.callerTerminalId !== undefined
        ? { terminalId: base.link.endpoint.callerTerminalId }
        : {}),
    });
    if (!parsed.ok) {
      base.notifier.alert(`${parsed.error.message} ${parsed.error.action}`, "error");
      base.detachNotifier();
      await base.link.hc.close();
      releaseRuntime(key);
      return;
    }
    const identity = parsed.value;
    const session = (childSession ??= makeSession(pi));
    let runtime: ChildRuntime | undefined;
    const local = base.resolved.settings;
    const effective = (): Settings => runtime?.effectiveSettings() ?? local;
    const stores = buildStores({
      agentDir: base.agentDir,
      scopeId: identity.scopeId,
      settings: effective,
      clock: deps.clock,
      ids: deps.ids,
      logger: base.logger,
    });
    const common = (settings: Settings): CommonDeps => ({
      clock: deps.clock,
      ids: deps.ids,
      logger: base.logger,
      trace: base.trace,
      settings,
      identity,
      pelegateVersion: deps.pelegateVersion,
    });
    const scope: ToolScope = scopeOf(identity);
    const expected = launchModel(deps.argv);
    const current: ChildSessionState = {} as ChildSessionState;

    runtime = new ChildRuntime({
      ...common(local),
      store: stores.store,
      evidence: stores.evidence,
      hc: base.link.hc,
      session,
      ...(expected !== undefined ? { expectedModel: () => expected } : {}),
      ...(session.onCompaction
        ? { compactionSignal: (listener) => session.onCompaction!(listener) }
        : {}),
      ownTools: () => [...(current.tools?.names ?? [])],
      shouldDeferSettle: () =>
        (current.side?.coalescer.pending() ?? 0) > 0 || hasOpenDelegations(stores, identity),
      onSettings: (settings) => onSnapshot(settings),
    });
    const rt = runtime;

    const onSnapshot = (settings: Settings): void => {
      if (current.settings || state !== current) return;
      current.settings = settings;
      // R19: the owner's bootstrap is the authority on depth.
      const bootstrap = stores.store.readBootstrap(identity.child!.mailbox);
      const depth = bootstrap?.depth ?? identity.depth;
      const delegates = depth < settings.delegation.maxAgentDepth;
      if (delegates) {
        const catalogInput: CatalogInput = {
          agentDir: base.agentDir,
          cwd: ctx.cwd,
          isProjectTrusted: () => ctx.isProjectTrusted(),
          settings: () => settings,
          requiredTools: (d) => requiredToolsFor(settings, d),
        };
        current.side = new OwnerSide({
          common: common(settings),
          hc: base.link.hc,
          stores,
          notifier: base.notifier,
          catalog: (deps.catalog ?? ((i) => defaultCatalog(deps, i)))(catalogInput),
          deps,
          ownerModel: () => session.model()?.id ?? modelToken(ctx),
          retention: false,
        });
      }
      const services = current.side?.services ?? depthLimited();
      const defs = [
        ...CHILD_TOOLS,
        ...(delegates
          ? (TOOLS as readonly ToolDef<TSchema, ChildToolContext>[]).filter(
              (t) => !PEER_TOOL_NAMES.has(t.name),
            )
          : []),
      ];
      const gate = (): GateInput => ({ settings, scope });
      current.tools = registerToolSet<ChildToolContext>(
        pi,
        defs,
        (info) => {
          if (state !== current) throw new Error(NOT_STARTED);
          return {
            settings,
            services,
            scope,
            identity,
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
      current.widget.refresh();
    };

    const view = (): AgentView => {
      if (state !== current) throw new Error(NOT_STARTED);
      return current.side?.status ?? rt.view;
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
    });
    const abort = new AbortController();
    Object.assign(current, {
      base,
      identity,
      runtime: rt,
      stores,
      widget,
      abort,
      started: Promise.resolve(),
    });
    state = current;
    widget.start();
    widget.refresh();
    current.started = (async () => {
      const startup = await rt.start(abort.signal);
      if (startup.status === "failed") {
        if (!abort.signal.aborted)
          base.notifier.alert(`${startup.message} ${startup.action}`, "error");
        return;
      }
      if (current.side && !abort.signal.aborted) await current.side.start(abort.signal);
    })().catch((error: unknown) => {
      if (!abort.signal.aborted)
        base.notifier.alert(
          `pelegate could not start this agent's runtime: ${error instanceof Error ? error.message : String(error)}. Ask the owner to stop this agent and start it again.`,
          "error",
        );
    });
  });

  pi.on("session_shutdown", async () => {
    const current = state;
    if (!current) return;
    state = undefined;
    const session = childSession;
    childSession = undefined;
    stopping = stopChildSession(current, session);
    await stopping;
    stopping = undefined;
  });
}

async function stopChildSession(
  s: ChildSessionState,
  session: ChildSessionHandle | undefined,
): Promise<void> {
  try {
    s.abort.abort();
    await s.started;
    s.widget.dispose();
    await s.side?.stopServices();
    await s.runtime.stop();
    await s.side?.coalescer.stop();
    s.base.detachNotifier();
    session?.dispose();
    await s.base.link.hc.close();
  } finally {
    releaseRuntime(s.base.key);
  }
}
