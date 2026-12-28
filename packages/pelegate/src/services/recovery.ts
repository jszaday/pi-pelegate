// Owner start-up reconciliation and retention (design section 4.6, amendments S1, F7, R3, R13,
// R17, R18, FM-18/19/21/23/27/59).
//
// Decisions:
// - Recovery reconciles by the pelegate.* labels via `terminal.list {all: true}`, never by `parent`
//   (S1). A terminal carrying this owner's labels is the identity proof; no repeated observation.
// - It never relaunches or resumes anything (FM-23, FM-37): it marks what died as exited, writes the
//   synthetic result (R5) and tells the owner how to resume, once.
// - Another core id, or an hc that cannot be read, means nothing is marked and nothing is killed
//   (R17): the report says why.
// - Garbage collection never deletes a file itself. Mailboxes and evidence go through the stores,
//   which resolve real paths and refuse symlinks and anything outside the data root (R3, R18);
//   orphan children go through the shared `terminate`, which re-checks the run label and core id.
// - An orphan is a child whose owning session is not this one (R13), whose chain of owners does not
//   lead to this session, that has been silent for `delegation.orphanTtlMs`, and whose owner is
//   proven gone (#26). A live `parent` terminal that is not ours means it lives. Otherwise the
//   owner's presence record decides (store/owner-presence.ts): a live or unprovable one keeps the
//   child. With no record (an older build) only a `parent` that is gone is proof; a child of an
//   owner that never had a terminal is kept. hc not listing an owner proves nothing by itself.
// - The orphan sweep (#sweepOrphans, at owner start and on every GC round) is separate from that
//   TTL rule: a live terminal of this scope whose owner session is exited or being stopped, or has
//   no mailbox state and is proven gone as above, cannot be told to stop by anyone, so it is
//   fenced and its subtree reaped at once (shared/reap.ts), and the user is told once. Terminals
//   owned by the scope's root session are never swept (they outlive the root by design), and
//   nothing outside this scope's label is touched.
// - A stop cut short by a crash or /reload mid-stop leaves its agents fenced (`stoppingAt`) and
//   possibly live: fenced, such an agent holds its children's results and refuses to delegate, so
//   it would never finish. Owner start (#finishStops, recovery only, never GC, which may run
//   beside a live stop) finishes that stop for each live agent this session owns that carries the
//   fence, and tells the user once. A settled state stays settled. Only fences set before this
//   service was built count: a newer one belongs to a stop or close this process is running now,
//   and reaping it twice would race that stop.

import { keptForResume } from "../kinds/resume-advice.ts";
import { KINDS } from "../kinds/registry.ts";
import type { HcBackend, HcTerminal } from "../ports/hc.ts";
import type { AgentState } from "../ports/records.ts";
import type { Notifier, SignalProcess } from "../ports/runtime.ts";
import type {
  EvidenceStore,
  MailboxEntry,
  MailboxIssue,
  MailboxStore,
  GoneTerminals,
  OwnerPresence,
  OwnerVerdict,
  RecipientSide,
  SessionReader,
} from "../ports/store.ts";
import type { GcReport, Recovery, RecoveryReport, StatusTracker } from "../ports/services.ts";
import { isAbortError } from "./shared/abort.ts";
import type { CommonDeps } from "./shared/deps.ts";
import { claudeLabels, ranOnClaude } from "./shared/claude-child.ts";
import { isHcError } from "./shared/hc-errors.ts";
import { LABEL_LABEL, LABEL_OWNER, LABEL_RUN } from "./shared/hc-labels.ts";
import { listOwnedAgents } from "./shared/owned-agents.ts";
import {
  readScopeWorld,
  readScopeWorldStepped,
  reapDepsOf,
  reapSubtree,
  targetOf,
  type ReapTarget,
} from "./shared/reap.ts";
import { isTerminated, terminate } from "./shared/terminate.ts";
import { traced } from "./shared/trace.ts";
import { type ResumableAgent, recoveryNotice } from "./status-attention.ts";
import { type DeadFacts, settleDeadAgent, unansweredRequestId } from "./status-exit.ts";

/** What `MailboxStore.scan` returns; the retention pass shares one between orphan reclaim and evidence usage. */
type ScanResult = { entries: MailboxEntry[]; issues: MailboxIssue[] };

const ATTACHMENT_KINDS = [
  "request",
  "steer",
  "interrupt",
  "reply",
  "ask",
  "ownerMessage",
  "result",
] as const;

/** Which side consumes each kind, to tell a record still awaiting delivery from a processed one. */
const RECIPIENT_OF = new Map<string, RecipientSide>(
  KINDS.map((def) => [def.name, def.delivery.recipient]),
);

/**
 * What the root must pass: CommonDeps plus `hc`, the owner's `store` and `evidence` stores,
 * `sessions` (to confirm a session file exists before offering resume), the `notifier`, and
 * optionally `status` (refreshed after recovery so the view reflects it).
 */
export interface RecoveryDeps extends CommonDeps {
  hc: HcBackend;
  store: MailboxStore;
  evidence: EvidenceStore;
  sessions: SessionReader;
  notifier: Notifier;
  status?: Pick<StatusTracker, "refresh">;
  /** Proves owners dead (see the header). Without it every owner counts as unrecorded. */
  owners?: OwnerPresence;
  /**
   * The store-level lease that lets one session per data root run each interval's store-wide
   * cleanup (mailboxes, temp files, evidence). Without it (no shared data root, a test) every
   * pass runs it.
   */
  lease?: Pick<MailboxStore, "runExclusiveSweep">;
  /** As `DelegationDeps.signalProcess`: the fence sweeps and the orphan sweep drain too. */
  signalProcess?: SignalProcess;
}

export class RecoveryService implements Recovery {
  readonly #d: RecoveryDeps;
  /** Fences older than this were set before this process started: their stop died with it. */
  readonly #startedAt: number;
  /** The evidence cap was exceeded by protected snapshots on the last sweep and already reported. */
  #overCapReported = false;

  constructor(deps: RecoveryDeps) {
    this.#d = deps;
    this.#startedAt = deps.clock.now();
  }

  recover(signal?: AbortSignal): Promise<RecoveryReport> {
    return traced(this.#d, "recovery", "recover", () => this.#recover(signal));
  }

  collectGarbage(signal?: AbortSignal): Promise<GcReport> {
    return traced(this.#d, "recovery", "collectGarbage", () => this.#collect(signal));
  }

  // -- recover --------------------------------------------------------------------------------

  async #recover(signal?: AbortSignal): Promise<RecoveryReport> {
    const { hc, store, identity, logger, settings } = this.#d;
    const report: RecoveryReport = { reattached: [], exited: [], unknownTerminals: [], issues: [] };
    // Before hc is read: an owner that cannot reach hc now is alive all the same.
    this.#claimOwnSession(report.issues);
    const owned = listOwnedAgents(store, identity);
    for (const issue of owned.issues) report.issues.push(issue.message);

    let terminals: HcTerminal[];
    let coreId: string;
    try {
      coreId = (await hc.serverStatus(signal)).core.id;
      // And again with the core id, once read, so the record can name this process's terminal.
      this.#claimOwnSession(report.issues, coreId);
      terminals = (
        await hc.list({ all: true, labels: { [LABEL_OWNER]: identity.sessionId } }, signal)
      ).terminals;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      report.issues.push(
        `Recovery could not read hc (${describe(error)}), so ${owned.entries.length} agent${owned.entries.length === 1 ? "" : "s"} were left exactly as they were. Start hc (\`hc server start\`) and restart pi or run list_agents to retry.`,
      );
      return this.#finish(report, [], signal);
    }

    const byRun = new Map<string, HcTerminal>();
    for (const term of terminals) {
      const run = term.labels[LABEL_RUN];
      if (run !== undefined) byRun.set(run, term);
    }
    const knownRuns = new Set(owned.entries.map((e) => e.state.runId));
    const died: ResumableAgent[] = [];

    for (const entry of [...owned.entries].sort((a, b) =>
      a.state.label.localeCompare(b.state.label),
    )) {
      const { state, mailbox } = entry;
      if (signal?.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError");
      if (state.coreId !== undefined && state.coreId !== coreId) {
        report.issues.push(
          `Agent "${state.label}" was launched under hc core ${state.coreId} but hc is now core ${coreId}, so its terminal cannot be checked and it was left alone (nothing was stopped or removed). Reconnect to the original core, or stop it there.`,
        );
        continue;
      }
      try {
        let term = byRun.get(state.runId);
        if (term === undefined && state.terminalId !== undefined)
          term = await this.#confirmByTerminalId(state, signal);
        if (term?.state === "live") {
          report.reattached.push(state.label);
          const stuck = this.#stuckLaunch(entry);
          if (stuck !== undefined) report.issues.push(stuck);
          continue;
        }
        if (
          state.lifecycle === "exited" &&
          unansweredRequestId(store, mailbox, state) === undefined
        )
          continue;
        const dead: DeadFacts =
          term === undefined
            ? {
                ...(state.terminalId !== undefined ? { terminalId: state.terminalId } : {}),
                gone: true,
                coreId,
              }
            : {
                terminalId: term.address,
                reason: term.reason ?? null,
                exitCode: term.exit_code ?? null,
                signal: term.signal ?? null,
                gone: false,
                coreId,
              };
        const settled = await settleDeadAgent(this.#d, mailbox, state.runId, dead, signal);
        if (settled.marked) {
          report.exited.push(state.label);
          died.push({
            label: state.label,
            definition: state.definition,
            ...(state.piSessionFile !== undefined ? { sessionFile: state.piSessionFile } : {}),
            ...(ranOnClaude(store, mailbox, state) ? { claude: true } : {}),
          });
        }
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        // One failed agent must not clear its valid siblings.
        logger.warn("recovery of one agent failed", { label: state.label, error: describe(error) });
        report.issues.push(
          `Recovery of agent "${state.label}" failed (${describe(error)}); it was left as it was. Check its mailbox, then restart pi to retry.`,
        );
      }
    }

    for (const term of terminals) {
      const run = term.labels[LABEL_RUN];
      if (run === undefined || knownRuns.has(run) || term.state !== "live") continue;
      report.unknownTerminals.push(term.address);
    }
    if (report.unknownTerminals.length > 0)
      report.issues.push(
        `hc has ${report.unknownTerminals.length} live terminal${report.unknownTerminals.length === 1 ? "" : "s"} labelled for this session but no mailbox state (${report.unknownTerminals.slice(0, settings.health.attentionMaxListed).join(", ")}); they were left running. Inspect them with \`hc list\` and remove them by hand if they are not yours.`,
      );
    try {
      await this.#finishStops(signal);
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      report.issues.push(
        `Finishing a stop that a restart cut short failed (${describe(error)}); those agents stay fenced and cannot delegate. Stop them with stop_agent, or restart pi to retry.`,
      );
    }
    try {
      await this.#sweepOrphans(signal);
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      report.issues.push(
        `The orphan sweep failed (${describe(error)}); orphaned agents may still run. Check hc, then restart pi to retry.`,
      );
    }

    return this.#finish(report, died, signal);
  }

  /** A terminal the labels missed (relabelled, or labels removed): trust it only if it still carries our run. */
  async #confirmByTerminalId(
    state: AgentState,
    signal?: AbortSignal,
  ): Promise<HcTerminal | undefined> {
    const found = await this.#d.hc.get(state.terminalId!, signal);
    return found?.labels[LABEL_RUN] === state.runId ? found : undefined;
  }

  /** FM-19: a live terminal whose child never reported startup within the startup window. */
  #stuckLaunch(entry: MailboxEntry): string | undefined {
    const { state, mailbox } = entry;
    if (state.lifecycle !== "starting") return undefined;
    if (this.#d.clock.now() - state.updatedAt < this.#d.settings.launch.startupTimeoutMs)
      return undefined;
    try {
      // A resumed mailbox still holds the previous run's outcome: only this run's counts.
      if (this.#d.store.readStartup(mailbox)?.runId === state.runId) return undefined;
    } catch {
      // An unreadable startup file counts as no outcome.
    }
    return `Agent "${state.label}" has a live terminal but never reported that it started (the owner probably ended mid-launch). It was left running; stop it with stop_agent "${state.label}" and delegate again.`;
  }

  async #finish(
    report: RecoveryReport,
    died: readonly ResumableAgent[],
    signal?: AbortSignal,
  ): Promise<RecoveryReport> {
    const { notifier, logger, settings } = this.#d;
    if (died.length > 0) {
      const withFiles: ResumableAgent[] = [];
      for (const agent of died) withFiles.push(await this.#existingSession(agent, signal));
      try {
        notifier.deliver(recoveryNotice(withFiles, settings.health.attentionMaxListed));
      } catch (error) {
        logger.warn("recovery notice was rejected", { error: describe(error) });
      }
    }
    for (const issue of report.issues.slice(0, settings.health.attentionMaxListed)) {
      try {
        notifier.alert(issue, "warning");
      } catch (error) {
        logger.warn("recovery alert failed", { error: describe(error) });
      }
    }
    if (this.#d.status !== undefined) {
      try {
        await this.#d.status.refresh(signal);
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        logger.warn("status refresh after recovery failed", { error: describe(error) });
      }
    }
    logger.info("recovery finished", {
      reattached: report.reattached.length,
      exited: report.exited.length,
      unknownTerminals: report.unknownTerminals.length,
      issues: report.issues.length,
    });
    return report;
  }

  async #existingSession(agent: ResumableAgent, signal?: AbortSignal): Promise<ResumableAgent> {
    if (agent.sessionFile === undefined) return agent;
    try {
      const found = await this.#d.sessions.locate({ path: agent.sessionFile }, signal);
      if (found !== undefined) return { ...agent, sessionFile: found.path };
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
    }
    return { label: agent.label, definition: agent.definition };
  }

  // -- garbage collection ---------------------------------------------------------------------

  async #collect(signal?: AbortSignal): Promise<GcReport> {
    const { store, evidence, clock, settings, logger } = this.#d;
    const report: GcReport = {
      removedMailboxes: 0,
      removedEvidence: 0,
      reclaimedOrphans: [],
      issues: [],
    };
    const cutoff = clock.now() - settings.mailbox.retentionMs;
    this.#claimOwnSession(report.issues, await this.#ownCoreId(signal));

    // Orphan work is per-session safety work and always runs, since it acts only on this hc core's
    // terminals. Store-wide work (every scope's mailboxes, peer inboxes and evidence) runs in one
    // session per data root per interval; the others skip it. Where it runs, the orphan work sits
    // between the mailbox cleanup and the evidence cleanup, as it always did (the reclaim settles
    // mailboxes the evidence sets then see, so a reclaim that changed one hands on no scan).
    let orphansRan = false;
    // Returns the store scan the reclaim took, so the evidence usage that follows in the same pass
    // reads from it instead of walking the store again; undefined when it took none or changed a
    // mailbox (its scan would show the state from before the change).
    const orphans = async (): Promise<ScanResult | undefined> => {
      orphansRan = true;
      let scanned: ScanResult | undefined;
      try {
        report.reclaimedOrphans.push(...(await this.#sweepOrphans(signal, true)));
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        report.issues.push(
          `The orphan sweep failed (${describe(error)}); orphaned agents may still run. Check hc and run again.`,
        );
      }
      try {
        scanned = await this.#reclaimOrphans(report, signal);
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        report.issues.push(
          `Orphan cleanup failed (${describe(error)}); no further orphans were stopped this round. Check hc and run again.`,
        );
      }
      return scanned;
    };
    const storeWide = async (): Promise<void> => {
      try {
        const sweep = store.collectBatches(cutoff, settings.mailbox.gcBatchSize);
        let step = sweep.next();
        // A turn for the event loop between batches (of the scan and of the removals); the sweep
        // holds nothing while it waits.
        while (!step.done) {
          await clock.sleep(0, signal);
          step = sweep.next();
        }
        const collected = step.value;
        report.removedMailboxes = collected.removed.length;
        for (const issue of collected.issues) report.issues.push(issue.message);
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        report.issues.push(
          `Mailbox cleanup failed (${describe(error)}); nothing more was removed from the mailbox store. Check the data directory and run again.`,
        );
      }
      try {
        for (const issue of await store.sweepTemporaryFiles(cutoff, signal))
          report.issues.push(issue.message);
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        report.issues.push(
          `Temporary-file cleanup failed (${describe(error)}); leftover temp files were not removed this round. Check the data directory and run again.`,
        );
      }

      const reclaimScan = await orphans();
      try {
        await this.#pruneOwners(cutoff, signal, reclaimScan);
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        report.issues.push(
          `Owner-record cleanup failed (${describe(error)}); old records stay in the data directory's owners folder. Check that it is readable and writable and run again.`,
        );
      }
      try {
        // The first usage may reuse the reclaim's scan, taken just now (after the mailbox cleanup, so
        // it already reflects the removals) when the reclaim changed no mailbox. That is safe because nothing is removed on this read
        // alone: the recheck below is what guards removal, and it always scans and reads afresh.
        const usage = await this.#evidenceUsage(signal, reclaimScan);
        const referenced = usage?.referenced;
        const recheck = () => this.#evidenceUsage(signal);
        if (usage === undefined || referenced === undefined) {
          report.issues.push(
            "Evidence cleanup was skipped because a mailbox could not be read, so its attachments might still be needed. Fix or remove the unreadable mailbox (see the other issues) and run again.",
          );
        } else {
          const removed = await evidence.collect(cutoff, referenced, signal, recheck);
          report.removedEvidence = removed.removed.length;
          // The cap never removes a snapshot a record still awaiting its recipient names, nor one of a
          // mailbox that is not settled or exited (`usage.protected`), nor an unnamed one younger than
          // the retention cutoff (its record may be about to be written).
          const cap = settings.evidence.totalMaxBytes;
          const trimmed = await evidence.trim(
            cap,
            { ...usage, keepNewerThan: cutoff },
            signal,
            recheck,
          );
          report.removedEvidence += trimmed.removed.length;
          // Reported once per condition: again only after the total has fit.
          if (trimmed.bytes > cap) {
            if (!this.#overCapReported)
              report.issues.push(
                `Evidence is ${trimmed.bytes} bytes, over the evidence.totalMaxBytes cap of ${cap}, and every remaining snapshot is still needed (an agent is running, a record is undelivered, or the snapshot is newer than mailbox.retentionMs), so nothing more could be removed. Stop or remove the agents that hold the attachments, wait for the retention window, or raise evidence.totalMaxBytes.`,
              );
            this.#overCapReported = true;
          } else this.#overCapReported = false;
        }
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        report.issues.push(
          `Evidence cleanup failed (${describe(error)}); no evidence was removed. Check the data directory and run again.`,
        );
      }
    };
    const { lease } = this.#d;
    if (lease === undefined) await storeWide();
    else {
      let outcome: Awaited<ReturnType<typeof lease.runExclusiveSweep>> | undefined;
      try {
        outcome = await lease.runExclusiveSweep(settings.mailbox.gcIntervalMs, storeWide);
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        report.issues.push(
          `The store-wide cleanup lease failed (${describe(error)}); the store-wide cleanup was skipped this round. Check that the data directory's locks folder is writable and run again.`,
        );
        if (!orphansRan) await orphans();
      }
      if (outcome?.ran && outcome.releaseFailure !== undefined)
        report.issues.push(
          `The store-wide cleanup ran, but releasing its lease failed (${outcome.releaseFailure}); other sessions may skip their cleanup until it is released. If no pelegate session is sweeping, remove the retention-sweep lock directory in the data directory's locks folder by hand.`,
        );
      if (outcome && !outcome.ran) {
        logger[outcome.problem ? "warn" : "info"](
          "store-wide cleanup skipped for this interval; another session of this data root does it",
          { reason: outcome.reason },
        );
        // A warning is dropped by some hosts, so a problem also goes into the report the owner is alerted from.
        if (outcome.problem)
          report.issues.push(`The store-wide cleanup was skipped this round: ${outcome.reason}.`);
        if (outcome.releaseFailure !== undefined)
          report.issues.push(
            `This session took the store-wide cleanup lease, found another session had just swept, and skipped, but releasing the lease failed (${outcome.releaseFailure}); other sessions may skip their cleanup until it is released. If no pelegate session is sweeping, remove the retention-sweep lock directory in the data directory's locks folder by hand.`,
          );
        await orphans();
      }
    }
    logger.info("garbage collection finished", {
      removedMailboxes: report.removedMailboxes,
      removedEvidence: report.removedEvidence,
      reclaimedOrphans: report.reclaimedOrphans.length,
      issues: report.issues.length,
    });
    return report;
  }

  #claimOwnSession(issues: string[], coreId?: string): void {
    const { owners, identity } = this.#d;
    const { terminalId } = identity;
    const own =
      terminalId === undefined || coreId === undefined ? undefined : { terminalId, coreId };
    try {
      owners?.claim(identity.sessionId, own);
    } catch (error) {
      const issue = describe(error);
      if (!issues.includes(issue)) issues.push(issue);
    }
  }

  /** The core of this session's terminal; undefined outside hc or when hc cannot be read now. */
  async #ownCoreId(signal?: AbortSignal): Promise<string | undefined> {
    if (this.#d.owners === undefined || this.#d.identity.terminalId === undefined) return undefined;
    try {
      return (await this.#d.hc.serverStatus(signal)).core.id;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      this.#d.logger.debug("owner record: hc core not read", { error: describe(error) });
      return undefined;
    }
  }

  /** Which of the owner's recorded terminals are not live now; undefined unless hc answered for all. */
  async #goneTerminals(owner: string, signal?: AbortSignal): Promise<GoneTerminals | undefined> {
    const { owners, hc, logger } = this.#d;
    if (owners === undefined) return undefined;
    try {
      const coreId = (await hc.serverStatus(signal)).core.id;
      const gone = new Set<string>();
      for (const id of owners.terminals(owner, coreId))
        if ((await hc.get(id, signal))?.state !== "live") gone.add(id);
      return { coreId, gone };
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      logger.debug("owner's terminals not read, so they prove nothing", {
        owner,
        error: describe(error),
      });
      return undefined;
    }
  }

  /** Bounds the owner records. An unreadable mailbox may name an owner, so it stops the removal. */
  async #pruneOwners(olderThan: number, signal?: AbortSignal, scanned?: ScanResult): Promise<void> {
    const { owners } = this.#d;
    if (owners === undefined) return;
    const { entries, issues } = scanned ?? (await this.#scan(signal));
    if (issues.length > 0) return;
    owners.prune(new Set(entries.map((e) => e.state.ownerSessionId)), olderThan);
  }

  /**
   * What the evidence sweep needs from the mailboxes, or undefined when one could not be read and
   * the sets may be incomplete. `referenced`: ids named by any record. `protected`: ids named by a
   * record its recipient side has not processed, or by a mailbox that is not settled or exited.
   * `settledAt`: per referenced id, the newest `updatedAt` (the mailbox's settle or exit time; the
   * state has no separate settle timestamp) among the mailboxes naming it.
   */
  async #evidenceUsage(
    signal?: AbortSignal,
    scanned?: ScanResult,
  ): Promise<
    | {
        referenced: Set<string>;
        protected: Set<string>;
        settledAt: Map<string, number>;
      }
    | undefined
  > {
    const { store, clock } = this.#d;
    const { entries, issues } = scanned ?? (await this.#scan(signal));
    if (issues.length > 0) return undefined;
    const referenced = new Set<string>();
    const protectedIds = new Set<string>();
    const settledAt = new Map<string, number>();
    let read = 0;
    for (const { mailbox, state } of entries) {
      // A turn for the event loop before every mailbox after the first, and the pass ends if
      // aborted; nothing is held meanwhile. A mailbox's reads (a listing per kind, two calls per
      // record, its processed sets) cost about eight times its scan step, so they yield one at a
      // time, not every `mailbox.gcBatchSize`: five would put the longest block over 100 ms at 2 ms per call.
      if (read++ > 0) await clock.sleep(0, signal);
      signal?.throwIfAborted();
      const done = state.lifecycle === "settled" || state.lifecycle === "exited";
      // Each side's processed set is read once per mailbox, not once per record.
      const processed = new Map<RecipientSide, ReadonlySet<string>>();
      for (const { record } of store.list(mailbox, ATTACHMENT_KINDS)) {
        const side = RECIPIENT_OF.get(record.kind);
        let marks = side === undefined ? undefined : processed.get(side);
        if (side !== undefined && marks === undefined) {
          marks = store.processedIds(mailbox, side);
          processed.set(side, marks);
        }
        const pending = side === undefined || !marks?.has(record.id);
        for (const attachment of record.attachments ?? []) {
          if (attachment.type !== "file") continue;
          const id = attachment.evidenceId;
          referenced.add(id);
          if (!done || pending) protectedIds.add(id);
          settledAt.set(id, Math.max(settledAt.get(id) ?? 0, state.updatedAt));
        }
      }
    }
    return { referenced, protected: protectedIds, settledAt };
  }

  /** `store.scan()` stepped: a turn for the event loop every `mailbox.gcBatchSize` mailboxes, the pass ending if aborted. */
  async #scan(signal?: AbortSignal): Promise<ScanResult> {
    const { store, clock, settings } = this.#d;
    const steps = store.scanBatches(settings.mailbox.gcBatchSize);
    for (;;) {
      signal?.throwIfAborted();
      const step = steps.next();
      if (step.done) return step.value;
      await clock.sleep(0, signal);
    }
  }

  /**
   * Returns the scan it took, or undefined when it took none (orphan reclaim disabled) or when it
   * settled or stopped any agent, since the scan then shows mailbox states from before that.
   */
  async #reclaimOrphans(report: GcReport, signal?: AbortSignal): Promise<ScanResult | undefined> {
    const { store, hc, identity, clock, settings, logger } = this.#d;
    const ttl = settings.delegation.orphanTtlMs;
    if (ttl === 0) return undefined;
    // One core id per sweep; an agent from another core, or one with no recorded core, is left alone
    // because its terminal's absence from this core's list proves nothing (R17).
    const coreId = (await hc.serverStatus(signal)).core.id;
    const scanned = await this.#scan(signal);
    // Set once the loop may have changed a mailbox (settle, terminate): the scan is then stale.
    let changed = false;
    const { entries } = scanned;
    const byPiSession = new Map(entries.map((e) => [e.state.piSessionId, e]));
    const rootOwner = (entry: MailboxEntry): string => {
      let current = entry;
      const seen = new Set<string>();
      while (!seen.has(current.state.runId)) {
        seen.add(current.state.runId);
        const parent = byPiSession.get(current.state.ownerSessionId);
        if (parent === undefined) break;
        current = parent;
      }
      return current.state.ownerSessionId;
    };
    for (const entry of entries) {
      const { state, mailbox } = entry;
      if (state.lifecycle === "exited") continue;
      if (state.coreId === undefined || state.coreId !== coreId) continue;
      if (rootOwner(entry) === identity.sessionId) continue;
      const lastSeen = Math.max(state.updatedAt, state.lastActivityAt ?? 0);
      if (clock.now() - lastSeen < ttl) continue;
      signal?.throwIfAborted();
      try {
        const listed = await hc.list({ all: true, labels: { [LABEL_RUN]: state.runId } }, signal);
        const term = listed.terminals.find((t) => t.labels[LABEL_RUN] === state.runId);
        if (term === undefined || term.state !== "live") {
          // Nothing is running: just record it, so retention can collect the mailbox later.
          changed = true;
          await settleDeadAgent(
            this.#d,
            mailbox,
            state.runId,
            term === undefined
              ? { gone: true, coreId }
              : {
                  terminalId: term.address,
                  reason: term.reason ?? null,
                  exitCode: term.exit_code ?? null,
                  signal: term.signal ?? null,
                  gone: false,
                  coreId,
                },
            signal,
          );
          continue;
        }
        if (await this.#ownerMayLive(state.ownerSessionId, term, signal)) continue;
        // Re-check just before acting (FM-18/27): the child must still be the same run, idle for
        // the whole TTL.
        const fresh = store.readState(mailbox);
        if (
          fresh === undefined ||
          fresh.runId !== state.runId ||
          fresh.updatedAt !== state.updatedAt
        )
          continue;
        changed = true;
        const result = await terminate(
          {
            hc,
            clock,
            logger,
            settings,
            ...(this.#d.signalProcess ? { signalProcess: this.#d.signalProcess } : {}),
          },
          {
            terminal: term.address,
            runId: state.runId,
            ...(state.coreId !== undefined ? { expectedCoreId: state.coreId } : {}),
            interrupt: true,
            drainMs: settings.delegation.stopTasksGraceMs,
            ...(ranOnClaude(store, mailbox, state) ? { claude: true } : {}),
            ...(signal !== undefined ? { signal } : {}),
          },
        );
        if (!isTerminated(result)) {
          for (const warning of result.warnings) report.issues.push(warning);
          continue;
        }
        changed = true;
        await settleDeadAgent(this.#d, mailbox, state.runId, { gone: true, coreId }, signal);
        report.reclaimedOrphans.push(state.label);
        logger.info("orphaned agent stopped", { label: state.label, runId: state.runId });
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        report.issues.push(
          `Orphaned agent "${state.label}" could not be checked (${describe(error)}); it was left running. Check hc and run cleanup again.`,
        );
      }
    }
    return changed ? undefined : scanned;
  }

  /** Finishes the stops a restart cut short (see the header). Returns the labels it stopped. */
  async #finishStops(signal?: AbortSignal): Promise<string[]> {
    const { logger, identity, notifier } = this.#d;
    const sig = signal ?? new AbortController().signal;
    const deps = reapDepsOf(this.#d, identity.scopeId);
    const world = await readScopeWorld(deps, sig);
    const roots = world.scope
      .filter(
        (e) =>
          e.state.ownerSessionId === identity.sessionId &&
          e.state.stoppingAt !== undefined &&
          e.state.stoppingAt < this.#startedAt &&
          world.terminals.some((t) => t.labels[LABEL_RUN] === e.state.runId && t.state === "live"),
      )
      .map((e) => targetOf(world, e));
    if (roots.length === 0) return [];
    const out = await reapSubtree(deps, world, roots, { keepSettled: true, signal: sig });
    for (const warning of out.warnings) logger.warn(warning);
    if (out.stopped.length > 0) {
      const text = `pelegate finished stopping ${out.stopped.length} agent${out.stopped.length === 1 ? "" : "s"} whose stop a restart cut short: ${out.stopped.join(", ")}. ${keptForResume(out.stopped, claudeLabels(this.#d.store, world))}`;
      try {
        notifier.alert(text, "warning");
      } catch (error) {
        logger.warn("finished-stop alert failed", { error: describe(error) });
      }
    }
    return out.stopped;
  }

  /**
   * Fences and reaps every orphaned subtree of this scope (see the header) and tells the user once.
   * Returns the labels of the agents it closed. `stepped` scans the scope in yielding steps (the
   * retention pass); owner start keeps the one-pass read.
   */
  async #sweepOrphans(signal?: AbortSignal, stepped = false): Promise<string[]> {
    const { hc, logger, identity, notifier } = this.#d;
    const sig = signal ?? new AbortController().signal;
    const deps = reapDepsOf(this.#d, identity.scopeId);
    const world = stepped
      ? await readScopeWorldStepped(
          { ...deps, store: this.#d.store },
          sig,
          this.#d.settings.mailbox.gcBatchSize,
        )
      : await readScopeWorld(deps, sig);
    const live = world.terminals.filter((t) => t.state === "live");
    const liveRuns = new Set(
      live.flatMap((t) => (t.labels[LABEL_RUN] ? [t.labels[LABEL_RUN]] : [])),
    );
    const bySession = new Map<string, MailboxEntry[]>();
    for (const entry of world.scope) {
      const list = bySession.get(entry.state.piSessionId) ?? [];
      list.push(entry);
      bySession.set(entry.state.piSessionId, list);
    }
    const ownerGone = async (owner: string, term: HcTerminal): Promise<boolean> => {
      // The scope's root session owns its children for good (they outlive it, design 2.5).
      if (owner === identity.scopeId) return false;
      const runs = bySession.get(owner);
      if (runs === undefined || runs.length === 0) {
        const parent = term.parent ?? undefined;
        if (parent !== undefined && (await hc.get(parent, sig))?.state === "live") return false;
        return this.#provenGone(owner, parent !== undefined, sig);
      }
      // A resumed session has several runs: the one still running, else the latest, decides.
      const current =
        runs.find((r) => liveRuns.has(r.state.runId)) ??
        [...runs].sort((a, b) => b.state.updatedAt - a.state.updatedAt)[0]!;
      if (liveRuns.has(current.state.runId) && current.state.stoppingAt === undefined) return false;
      return current.state.lifecycle === "exited" || current.state.stoppingAt !== undefined;
    };
    const orphans: ReapTarget[] = [];
    for (const term of live) {
      const run = term.labels[LABEL_RUN];
      const owner = term.labels[LABEL_OWNER];
      if (run === undefined || owner === undefined) continue;
      if (!(await ownerGone(owner, term))) continue;
      const entry = world.scope.find((e) => e.state.runId === run);
      orphans.push(
        entry
          ? targetOf(world, entry)
          : { label: term.labels[LABEL_LABEL] ?? term.address, runId: run, terminal: term },
      );
    }
    if (orphans.length === 0) return [];
    // Reap from the top orphans only: an orphan under another orphan is in that one's subtree.
    const orphanSessions = new Set(orphans.flatMap((o) => (o.state ? [o.state.piSessionId] : [])));
    const roots = orphans.filter(
      (o) => !orphanSessions.has(o.terminal?.labels[LABEL_OWNER] ?? o.state?.ownerSessionId ?? ""),
    );
    const out = await reapSubtree(deps, world, roots, { keepSettled: true, signal: sig });
    for (const warning of out.warnings) logger.warn(warning);
    if (out.stopped.length > 0) {
      const text = `pelegate closed ${out.stopped.length} orphaned agent${out.stopped.length === 1 ? "" : "s"}: ${out.stopped.join(", ")}. Their owner had exited or was being stopped, so nothing could stop them. ${keptForResume(out.stopped, claudeLabels(this.#d.store, world))}`;
      try {
        notifier.alert(text, "warning");
      } catch (error) {
        logger.warn("orphan sweep alert failed", { error: describe(error) });
      }
    }
    return out.stopped;
  }

  /** A live `parent` terminal that is not ours, or an owner not proven gone (see the header). */
  async #ownerMayLive(owner: string, term: HcTerminal, signal?: AbortSignal): Promise<boolean> {
    const parent = term.parent ?? undefined;
    if (parent !== undefined && parent !== this.#d.identity.terminalId) {
      const found = await this.#d.hc.get(parent, signal);
      if (found?.state === "live") return true;
    }
    return !(await this.#provenGone(owner, parent !== undefined, signal));
  }

  /**
   * The verdict once no live `parent` terminal speaks for the owner.
   */
  async #provenGone(owner: string, hadTerminal: boolean, signal?: AbortSignal): Promise<boolean> {
    const hc = await this.#goneTerminals(owner, signal);
    const verdict: OwnerVerdict = this.#d.owners?.judge(owner, hc) ?? "unrecorded";
    if (verdict === "dead" || (verdict === "unrecorded" && hadTerminal)) return true;
    if (verdict !== "alive")
      this.#d.logger.debug("agent kept: its owner cannot be proven gone", {
        owner,
        verdict,
      });
    return false;
  }
}

function describe(error: unknown): string {
  if (isHcError(error)) return `${error.kind}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

// TODO(#27) P3 (FM-21): a startup claim held by a dead process is broken by the store's
// own process check; breaking one whose terminal hc reports finished while the holder pid lives
// needs a MailboxStore method (not in the frozen port).
