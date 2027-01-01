// The pi-free half of the owner composition: the stores, the owner-side services and the teardown
// helper that both the pi owner root and the Claude Code owner (src/cli/owner-main.ts) build on.
// Extracted from runtime/owner-root.ts unchanged (that file re-exports every name moved here), so
// a process that is not pi can construct the same OwnerSide without importing pi.

import { createHash } from "node:crypto";
import { join } from "node:path";
import { CHILD_TOOLS } from "../child-tools/registry.ts";
import { asLeaf, definitionDelegationEnabled } from "../definitions/agent-definitions.ts";
import { translateNeutral } from "../definitions/neutral-definitions.ts";
import { KINDS } from "../kinds/registry.ts";
import type { AgentDefinition, DefinitionCatalog, OwnerTools } from "../ports/definitions.ts";
import type { OwnAuthority } from "../ports/approval.ts";
import type { HcBackend } from "../ports/hc.ts";
import type {
  Clock,
  Env,
  IdGen,
  Logger,
  Notifier,
  SelfIdentity,
  SignalProcess,
} from "../ports/runtime.ts";
import type { Outcome, PeerService } from "../ports/services.ts";
import type { MailboxEntry } from "../ports/store.ts";
import { RegistryAttribution } from "../store/journal-attribution.ts";
import type { ReconcileScheduler } from "../ports/journal-reconcile.ts";
import { createReconcileScheduler } from "../services/journal-reconcile.ts";
import { createJournalAlerts, type JournalAlerts } from "../services/journal-alerts.ts";
import type { ProcessJournal } from "../store/journal-notifier.ts";
import type { OwnerServices } from "../ports/tool.ts";
import type { Settings } from "../settings/schema.ts";
import { Delegation } from "../services/delegation.ts";
import { AgentInspectionService } from "../services/inspection.ts";
import type { LaunchHost } from "../services/launch.ts";
import { MessagingServiceImpl } from "../services/messaging.ts";
import { CoalescingNotifier } from "../services/owner-notices.ts";
import { PeerServiceImpl } from "../services/peers.ts";
import { RecoveryService } from "../services/recovery.ts";
import { RetentionLifecycle } from "../services/retention.ts";
import type { CommonDeps } from "../services/shared/deps.ts";
import { fail } from "../services/shared/outcome.ts";
import { listOwnedAgents } from "../services/shared/owned-agents.ts";
import { StatusTrackerService } from "../services/status-tracker.ts";
import { FileEvidenceStore } from "../store/evidence.ts";
import { claimProcessLock, ProcessLockOccupiedError } from "../store/lock.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { FileOwnerPresence } from "../store/owner-presence.ts";
import { FilePeerInboxCollector } from "../store/peer-gc.ts";
import { resolveResultRef } from "../store/result-refs.ts";
import { FileSessionReader } from "../store/session-reader.ts";
import { sweepTrace } from "../store/trace-sweep.ts";
import { COMMON_TOOLS } from "../tools/common-registry.ts";
import { listPeers } from "../tools/list-peers.ts";
import { messagePeer } from "../tools/message-peer.ts";
import { TOOLS } from "../tools/registry.ts";

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** What the owner side takes from outside its process: a subset of the pi root's `RootDeps`. */
export interface OwnerSideDeps {
  /** The process environment (the Env adapter's frozen copy). */
  env: Env;
  /** Absolute path of the pi extension entry for pi children; absent when none is known (`LaunchInput`). */
  extensionPath?: string;
  /** Absolute path of pelegate's own CLI entry (`cli/main`), which a Claude child's hooks and MCP server run. */
  claudeMainPath: string;
  /** Absolute command and directory checks for Delegation (see `RootDeps.host`). */
  host: LaunchHost & { realpath?(path: string, signal?: AbortSignal): Promise<string | undefined> };
}

export interface Stores {
  /** The process's change journal (`buildStores` input `journal`). */
  journal: ProcessJournal;
  dataRoot: string;
  store: FileMailboxStore;
  evidence: FileEvidenceStore;
  sessions: FileSessionReader;
}

/** `<dataRoot>/{mailboxes,peers,evidence,locks}`; result refs resolve in `scopeId`. */
export function buildStores(input: {
  /** Root of pelegate's state (`resolveDataRoot`). */
  dataRoot: string;
  /** pi's agent directory, where pi's session files live. */
  agentDir: string;
  scopeId: string;
  settings: () => Settings;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  /**
   * The process's change journal (store/journal-notifier.ts), built once by the composition root:
   * its notifier is the sink of every store it builds, and its follower is the owner's discovery.
   */
  journal: ProcessJournal;
}): Stores {
  const { dataRoot } = input;
  const store = new FileMailboxStore({
    mailboxRoot: join(dataRoot, "mailboxes"),
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
    scopeIndexPath: join(dataRoot, "mailbox-scope-index.json"),
    kinds: KINDS,
    settings: input.settings,
    clock: input.clock,
    logger: input.logger,
    notices: input.journal.notices,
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
  return { dataRoot, store, evidence, sessions, journal: input.journal };
}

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

/**
 * What a definition's `approvalTools: ["*"]` may gate (#377): the owner's `active` tools without
 * any pelegate tool, by registered (prefixed) name, and those it holds only behind approval.
 */
export function ownerToolsFor(
  settings: Settings,
  active: readonly string[],
  gated: readonly string[],
): OwnerTools {
  const own = new Set(
    [...CHILD_TOOLS, ...COMMON_TOOLS, ...TOOLS].map((t) => prefixed(settings, t.name)),
  );
  return { held: active.filter((name) => !own.has(name)), gated };
}

/** Peers are top-level only (design section 6): a child never registers these tools. */
export const PEER_TOOL_NAMES: ReadonlySet<string> = new Set([listPeers.name, messagePeer.name]);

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

/** Lifecycles in which an agent with an active request is still working. */
export const LIVE: ReadonlySet<string> = new Set([
  "starting",
  "accepted",
  "running",
  "awaiting-owner",
]);

/** An agent with a request it is still working on. */
const isWorking = (entry: MailboxEntry): boolean =>
  entry.state.activeRequestId !== undefined && LIVE.has(entry.state.lifecycle);

/** The labels of the agents this child launched that are still working. */
export function runningDelegations(
  stores: Pick<Stores, "store">,
  identity: Pick<SelfIdentity, "scopeId" | "sessionId">,
): string[] {
  return listOwnedAgents(stores.store, identity)
    .entries.filter(isWorking)
    .map((entry) => entry.state.label);
}

/** True while an agent this child launched is still working or its result is not yet delivered. */
export function hasOpenDelegations(
  stores: Pick<Stores, "store">,
  identity: Pick<SelfIdentity, "scopeId" | "sessionId">,
): boolean {
  const { store } = stores;
  return listOwnedAgents(store, identity).entries.some(
    (entry) =>
      isWorking(entry) ||
      store
        .list(entry.mailbox, ["result"])
        .some((r) => !store.isProcessed(entry.mailbox, "owner", r.record.id)),
  );
}

/**
 * Whether this child gets the owner tools and services (R19): only the owner's bootstrap decides
 * its depth. Without a readable bootstrap it fails closed and says why.
 */
export function ownerToolsAllowed(
  bootstrap: { depth: number } | undefined,
  settings: Pick<Settings, "delegation">,
): { allowed: boolean; problem?: string } {
  if (bootstrap === undefined)
    return {
      allowed: false,
      problem:
        "pelegate could not read the owner's bootstrap record for this agent, so its depth is unknown and it may not delegate. Ask the owner to stop this agent and start it again.",
    };
  return { allowed: bootstrap.depth < settings.delegation.maxAgentDepth };
}

/**
 * A child's identity with the limits its owner recorded in the bootstrap: the depth and the
 * definitions it may start. Its owner side is built on this, for both harnesses, because the same
 * values in PELEGATE_DEPTH and PELEGATE_ALLOWED_DEFINITIONS are only what the process was told.
 */
export function withOwnerLimits(
  identity: SelfIdentity,
  bootstrap: { depth: number; allowedDefinitions: readonly string[] },
): SelfIdentity {
  const { depth, allowedDefinitions } = bootstrap;
  return {
    ...identity,
    depth,
    ...(identity.child ? { child: { ...identity.child, allowedDefinitions } } : {}),
  };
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

export interface OwnerSideInput {
  common: CommonDeps;
  hc: HcBackend;
  stores: Stores;
  notifier: Notifier;
  catalog: DefinitionCatalog;
  deps: OwnerSideDeps;
  /** The current model as `provider/id`, inherited by fresh children (D1). */
  ownerModel(): string | undefined;
  retention: boolean;
  /** `DelegationDeps.trustsProject`. */
  trustsProject(cwd: string): boolean;
  /** Present for a child: what it may approve for its own children alone (#403). */
  ownAuthority?: OwnAuthority;
  /** Top-level only: build the PeerService (else children's peers_unavailable stub). */
  peers?: { sessionName(): string | undefined };
  /**
   * A peer service the caller built, used instead of `peers` (the CLI owner's `hook rewake` process
   * owns the inbox watch, so its MCP server passes a service whose start and stop do nothing).
   */
  peerService?: PeerService;
  /** Evidence this owner may read although no mailbox of its agents names it (`holdsWholeText`). */
  holdsWholeText?(id: string): boolean;
  /** Proves a pid is a run's process before signalling it (adapters/process-signal.ts); without it a stop falls back to hc. */
  signalProcess?: SignalProcess;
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
  /** The session's reconcile scheduler and its journal alerts (#281). */
  readonly #reconcile: ReconcileScheduler;
  readonly #alerts: JournalAlerts;
  readonly #owners: FileOwnerPresence;

  /** The journal alerts (#281), for diagnostics and the bench. */
  get journalAlerts(): JournalAlerts {
    return this.#alerts;
  }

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
      openSenders: () => this.messaging.openAssignments(),
    });
    const notifier = this.coalescer;
    const { signalProcess } = input;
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
      ...(signalProcess ? { signalProcess } : {}),
      ownerEnv: deps.env,
      ...(deps.extensionPath === undefined ? {} : { extensionPath: deps.extensionPath }),
      claudeRuntime: { nodePath: process.execPath, mainPath: deps.claudeMainPath },
      translate: translateNeutral,
      asLeaf,
      delegationEnabled: definitionDelegationEnabled,
      ownerModel: input.ownerModel,
      trustsProject: input.trustsProject,
    });
    const delegation = this.delegation;
    // Discovery (#281, docs/design-mailbox-journal.md sections 5.6 and 7.2): both consumers read
    // the process's follower and share one reconcile scheduler; the journal alerts tell the user
    // when that scan finds changes nothing announced.
    const journal = stores.journal;
    const reconcile = createReconcileScheduler({
      clock: common.clock,
      logger: common.logger,
      settings: common.settings,
      store,
      scopeId: common.identity.scopeId,
      follower: journal.follower,
      writerDropped: () => journal.notices.stats().dropped,
    });
    const hostId = journal.hostId();
    this.#alerts = createJournalAlerts({
      clock: common.clock,
      logger: common.logger,
      settings: common.settings,
      notifier,
      follower: journal.follower,
      reconcile,
      ...(hostId === undefined
        ? {}
        : {
            attribution: new RegistryAttribution({
              journalDir: join(stores.dataRoot, "journal"),
              locksDir: journal.locksDir,
              hostId,
              settings: () => common.settings,
              report: (what, error) =>
                common.logger.debug(`journal: reading the ${what} failed`, {
                  error: errorText(error),
                }),
            }),
          }),
    });
    this.#reconcile = reconcile;
    const reading = { follower: journal.follower, reconcile };
    this.status = new StatusTrackerService({
      ...common,
      hc,
      store,
      sessions,
      notifier,
      closeFinished: (label, runId, signal) => delegation.closeAfterResult(label, runId, signal),
      ...(input.localIdle ? { localIdle: input.localIdle } : {}),
      // The tracker never polls the follower; the owner watcher does.
      journal: reading,
    });
    this.messaging = new MessagingServiceImpl({
      ...common,
      journal: reading,
      store,
      evidence,
      hc,
      notifier,
      claimDelivery: deliveryClaimer(join(stores.dataRoot, "locks")),
      onMarked: (mailbox) => this.status.noteMailboxChange(mailbox),
      ...(input.ownAuthority ? { ownAuthority: input.ownAuthority } : {}),
    });
    this.#owners = new FileOwnerPresence({
      root: join(stores.dataRoot, "owners"),
      hostId: () => journal.hostId(),
    });
    this.recovery = new RecoveryService({
      owners: this.#owners,
      ...common,
      ...(signalProcess ? { signalProcess } : {}),
      hc,
      store,
      evidence,
      sessions,
      notifier,
      status: this.status,
      lease: store,
    });
    this.inspection = new AgentInspectionService({
      ...common,
      hc,
      store,
      evidence,
      sessions,
      catalog: input.catalog,
      status: this.status,
      ...(input.holdsWholeText ? { holdsWholeText: input.holdsWholeText } : {}),
    });
    this.retention = input.retention
      ? new RetentionLifecycle({
          ...common,
          recovery: this.recovery,
          notifier,
          journal: stores.journal,
          traceFiles: {
            sweep: () =>
              sweepTrace({
                dataRoot: stores.dataRoot,
                settings: () => common.settings,
                now: () => common.clock.now(),
              }),
          },
        })
      : undefined;
    this.peers = input.peerService
      ? input.peerService
      : input.peers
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
      status: this.status,
    };
  }

  /** session_start: recover, then the status tracker, the watcher and retention (R1-safe). */
  async start(signal: AbortSignal): Promise<void> {
    await this.coalescer.start();
    if (signal.aborted) return;
    const report = await this.recovery.recover(signal);
    for (const issue of report.issues) this.#notifier.alert(issue, "warning");
    if (signal.aborted) return;
    // The alerts subscribe before anything polls the follower, so they hear its first
    // batch; the watcher's start polls it before its first walk (section 7.1); the scheduler starts
    // after both consumers. Its start scan runs on a timer a turn later, so a scheduler started
    // first would still reach them; the order only states the intent.
    await this.#alerts.start(signal);
    if (signal.aborted) return;
    await this.status.start(signal);
    if (signal.aborted) return;
    await this.messaging.start(signal);
    if (signal.aborted) return;
    await this.#reconcile.start(signal);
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
      ["stop the reconcile scan", () => this.#reconcile.stop()],
      ["stop the journal alerts", () => this.#alerts.stop()],
      ["stop the status tracker", () => this.status.stop()],
      ["release the owner record", () => this.#owners.leave()],
    ]);
  }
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
