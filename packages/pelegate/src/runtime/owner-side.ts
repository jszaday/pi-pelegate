// The pi-free half of the owner composition: the stores, the owner-side services and the teardown
// helper that both the pi owner root and the Claude Code owner (src/cli/owner-main.ts) build on.
// Extracted from runtime/owner-root.ts unchanged (that file re-exports every name moved here), so
// a process that is not pi can construct the same OwnerSide without importing pi.

import { createHash } from "node:crypto";
import { join } from "node:path";
import { CHILD_TOOLS } from "../child-tools/registry.ts";
import { asLeaf, definitionDelegationEnabled } from "../definitions/agent-definitions.ts";
import { KINDS } from "../kinds/registry.ts";
import type { AgentDefinition, DefinitionCatalog } from "../ports/definitions.ts";
import type { HcBackend } from "../ports/hc.ts";
import type { Clock, Env, IdGen, Logger, Notifier, SignalProcess } from "../ports/runtime.ts";
import type { Outcome, PeerService } from "../ports/services.ts";
import type { MailboxChangeSink } from "../ports/store.ts";
import type { JournalShadow } from "../ports/journal-shadow.ts";
import { createJournalShadow } from "../store/journal-shadow.ts";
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
import { StatusTrackerService } from "../services/status-tracker.ts";
import { FileEvidenceStore } from "../store/evidence.ts";
import { claimProcessLock, ProcessLockOccupiedError } from "../store/lock.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { FilePeerInboxCollector } from "../store/peer-gc.ts";
import { resolveResultRef } from "../store/result-refs.ts";
import { FileSessionReader } from "../store/session-reader.ts";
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
  /** The process's change journal, when the root built one (`buildStores` input `journal`). */
  journal?: ProcessJournal;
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
   * The process's change-journal notifier (store/journal-notifier.ts), built once by the
   * composition root and shared by every store it builds. Absent: the stores announce nothing.
   */
  notices?: MailboxChangeSink;
  /** The process's journal: its notifier is the stores' sink, its follower feeds the owner's shadow, and its host id names the shadow's stats. */
  journal?: ProcessJournal;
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
    ...((input.notices ?? input.journal?.notices)
      ? { notices: (input.notices ?? input.journal?.notices)! }
      : {}),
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
  return {
    dataRoot,
    store,
    evidence,
    sessions,
    ...(input.journal ? { journal: input.journal } : {}),
  };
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
  /** Top-level only: build the PeerService (else children's peers_unavailable stub). */
  peers?: { sessionName(): string | undefined };
  /**
   * A peer service the caller built, used instead of `peers` (the CLI owner's `hook rewake` process
   * owns the inbox watch, so its MCP server passes a service whose start and stop do nothing).
   */
  peerService?: PeerService;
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
  readonly #shadow: JournalShadow | undefined;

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
      // TODO(#281): journal and auto modes pass the same `journal: { follower, reconcile }` here as
      // to the owner watcher below (see the wiring there); the tracker never polls the follower.
      // Mixed mode keeps the store watch, as scan and shadow do.
    });
    // Shadow mode: the owner's watcher compares its walk with the journal's notices; nothing acts on
    // one. The shadow subscribes to the process's one journal follower rather than reading itself.
    const journal = stores.journal;
    const hostId = common.settings.journal.mode === "scan" ? undefined : journal?.hostId();
    const shadow =
      hostId === undefined || journal === undefined
        ? undefined
        : createJournalShadow({
            journalDir: join(stores.dataRoot, "journal"),
            locksDir: journal.locksDir,
            hostId,
            settings: () => common.settings,
            clock: common.clock,
            logger: common.logger,
            follower: journal.follower,
          });
    // The watcher closes it when it ran; stopServices closes it when the watcher never started.
    this.#shadow = shadow;
    // TODO(#281): journal and auto modes turn on the watcher's journal path (#279) here, and the
    // status tracker's (#280) above: build one
    // `createReconcileScheduler({ clock, logger, settings, store, scopeId, follower:
    // journal.follower, writerDropped: () => journal.notices.stats().dropped })` shared with the
    // status tracker, pass `journal: { follower: journal.follower, reconcile }` below (and no
    // shadow), start the scheduler after `messaging.start` so the watcher has subscribed, and stop
    // it with the other services. With this order the watcher's own start polls the follower first,
    // so the scheduler never hears the first active batch and its baseline trigger does not fire;
    // its start scan still runs after that baseline, as section 7.1 requires. Until then no root
    // passes it, so scan and shadow are unchanged.
    this.messaging = new MessagingServiceImpl({
      ...common,
      ...(shadow ? { shadow } : {}),
      store,
      evidence,
      hc,
      notifier,
      claimDelivery: deliveryClaimer(join(stores.dataRoot, "locks")),
      onMarked: () => this.status.noteMailboxChange(),
    });
    this.recovery = new RecoveryService({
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
    });
    this.retention = input.retention
      ? new RetentionLifecycle({
          ...common,
          recovery: this.recovery,
          notifier,
          ...(stores.journal ? { journal: stores.journal } : {}),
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
      ["close the journal shadow", () => this.#shadow?.close()],
      ["stop the status tracker", () => this.status.stop()],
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
