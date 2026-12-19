// The owner's journal alerts in `journal` mode (docs/design-mailbox-journal.md section 7.2, slice 7
// #281): one per owner session. Discovery itself never changes here: the owner watcher and the
// status tracker always read notices, with the reconcile scan as the backstop. This service only
// tells the owner's user when that backstop is doing work the journal should have done.
//
// Decisions:
// - Older builds are not supported on a shared data root (the hard cut of section 12.6): a change
//   made by a process that does not announce is found by the reconcile scan, within
//   journal.reconcileMs, and the user is told once, with what to do. Nothing is killed, stopped or
//   switched (AGENTS.md red line 5); there is no second discovery path to keep alive for it.
// - Unannounced change. Every reconcile scan reads each in-scope mailbox's state; this compares it
//   with the previous scan's and finds, per mailbox, a new state (`state`), a mailbox that appeared
//   (`created`) or one that disappeared (`removed`). A change is explained by a notice of its
//   mailbox heard since the previous scan ran or within journal.noticeGraceMs after this one, whose
//   kind could have made it (as the shadow matches, #289): `state` by a state notice, `removed` by a
//   removed or reset notice, `created` by any notice; a reset, removed, unknown or later kind
//   explains every change. The notices heard are pruned at each scan, so "since the previous scan"
//   needs no time test.
// - A scan that does not count (section 7.2): one after a follower batch that was inactive,
//   incomplete or carried reconcile reasons, or one triggered by a reason or a recovery (this
//   process's own dropped notices). A lost notice and an older writer look the same there, and the
//   scan covers both. A writer's dropped notices reach the follower as a `drops` reason when its
//   presence record's count rises; a later drop is published only at the writer's next refresh and
//   read at the follower's next registry read, so an unexplained change is judged twice: at the
//   grace, when a failing writer or one of this host proven dead by its series lock
//   (MissAttribution) excuses it while its record is still fresh, and again unannouncedWaitMs
//   after the scan, when any reason heard since the previous scan excuses it. That wait is derived,
//   not journal.registryStaleMs: a drop made just before the scan is published at the writer's next
//   refresh (up to journal.registryRefreshMs), read at the follower's next registry read (up to
//   another), on the follower poll that does it (up to mailbox.watchFallbackPollMs, the journal
//   poll's fixed interval). Tying it to the stale age would need a cross-field rule that the
//   shipped defaults break (2 x 30 s + 60 s, the poll's maximum, is above the 90 s stale age), and
//   the stale age bounds something else: how long a silent writer counts as present. The
//   registry's cumulative drop count is never read: one old drop must not excuse every later miss.
//   A notice heard at either stage, up to the next scan, still explains the change; one heard
//   after the next scan is that scan's.
// - A mailbox the scan could not read keeps its last state, and when the scan's issues reach
//   mailbox.issueLimit (the list is truncated, so an unreadable mailbox may be missing from it)
//   every mailbox it did not list keeps its last state: neither is a removal, and reading it again
//   unchanged is no change. A mailbox first seen unreadable is recorded with no state, and the first
//   state read for it is not compared. Residual: past mailbox.issueLimit a mailbox never seen before
//   and unreadable is not recorded, so its first readable scan counts as a creation.
// - A child refuses to start when its pelegate version differs from its owner's (the bootstrap check
//   in services/child-runtime.ts), so the realistic unannounced writer is an agent started before an
//   upgrade and still running, or another session of an older version on the same data root.
// - The alert is raised once per episode: an episode starts with an unannounced change and ends
//   when journal.quietWindowMs passes with no other; each one restarts the window. Every
//   unannounced change is logged.
// - A journal that stops being followed (its marker became unreadable, not ready or of another
//   major: another version migrated it, or a migration is under way) is alerted once per stretch,
//   and only when the stretch lasts journal.reconcileMs: delivery is the reconcile scan's
//   meanwhile, so a shorter stretch (a migration's ready check, a transient read error) delays
//   nothing by more than the backstop's own bound, and an alert would report a delay already over.
//   Every stretch is logged. A journal never followed since this session started is not alerted
//   here: its marker is absent until the first announced write of a fresh data root, and this
//   process's own writer warns when it cannot open the journal.
// - Cost: a map update per notice heard, one pass over the scan's entries per reconcile scan, and a
//   read of the registry only when a change is still unexplained at the grace.
// - Never throws into the follower, the scheduler or the notifier's caller.

import type { MissAttribution } from "../ports/journal-alerts.ts";
import type { JournalBatch, JournalFollower } from "../ports/journal-follower.ts";
import type { ReconcileScan, ReconcileScheduler } from "../ports/journal-reconcile.ts";
import type { Clock, Logger, Notifier, TimerHandle } from "../ports/runtime.ts";
import type { Lifecycle } from "../ports/services.ts";
import type { Settings } from "../settings/schema.ts";
import { LifecycleGuard } from "./shared/lifecycle-guard.ts";

export interface JournalAlertsDeps {
  clock: Clock;
  logger: Logger;
  settings: Settings;
  /** The owner's notifier: the alerts go to its user. */
  notifier: Pick<Notifier, "alert">;
  /** The process's follower: whether the journal is followed, and the notices heard. */
  follower: Pick<JournalFollower, "subscribe">;
  /** The session's reconcile scheduler: each scan is compared with the previous one. */
  reconcile: Pick<ReconcileScheduler, "subscribe">;
  /** The registry and the series locks; absent, only a tainted interval excuses a miss. */
  attribution?: MissAttribution;
}

/** Counters for the log, the tests and the bench. */
export interface JournalAlertsStats {
  /** Changes a reconcile scan found that no notice explained and nothing excused. */
  unannounced: number;
  /** Changes no notice explained that something else did (a gap, drops, a failing or dead writer). */
  unattributed: number;
  /** Unannounced-writer alerts raised (one per episode). */
  alerts: number;
  /** Inactive-journal alerts raised: stretches unfollowed for journal.reconcileMs after it was followed. */
  inactive: number;
}

export interface JournalAlerts extends Lifecycle {
  stats(): JournalAlertsStats;
}

/** Notice kinds that explain only some changes; any other kind explains every one. */
const SPECIFIC: ReadonlySet<string> = new Set([
  "created",
  "state",
  "record",
  "processed",
  "deleted",
]);
type ScanChange = "state" | "created" | "removed";

/** Whether a notice (kind, with `:<recordKind>` when it has one) could have made a scan change. */
export function noticeExplains(notice: string, change: ScanChange): boolean {
  const kind = notice.split(":")[0]!;
  if (!SPECIFIC.has(kind)) return true;
  if (change === "created") return true;
  if (change === "state") return kind === "state";
  return false;
}

/**
 * How long after a reconcile scan a change no notice explained waits for its writer's dropped
 * notices to be reported, before it counts as unannounced: two journal.registryRefreshMs (the
 * writer's next refresh publishes the drop, the follower's next registry read sees it) plus
 * mailbox.watchFallbackPollMs (the follower poll that reads it). Never shorter than the grace.
 */
export function unannouncedWaitMs(settings: Settings): number {
  const { registryRefreshMs, noticeGraceMs } = settings.journal;
  return Math.max(
    noticeGraceMs,
    registryRefreshMs + registryRefreshMs + settings.mailbox.watchFallbackPollMs,
  );
}

/** A notice names a mailbox by its directory name; the store's id is its path. */
const dirName = (mailbox: string): string => mailbox.split(/[\\/]/).pop() ?? mailbox;

/** A mailbox as the last scan saw it: its state (absent while never read) and its agent's label. */
interface Seen {
  state?: string;
  label?: string;
}

interface Pending {
  mailbox: string;
  /** The agent's label, for the user: the alert names agents, not hash directories. */
  label: string | undefined;
  change: ScanChange;
  /** The previous scan: notices heard after it explain the change, and reasons after it excuse it. */
  since: number;
  /** The scan that saw it. */
  at: number;
  /** No notice explained it at the grace, and no failing or dead writer excused it. */
  unexplained: boolean;
}

export function createJournalAlerts(deps: JournalAlertsDeps): JournalAlerts {
  return new Alerts(deps);
}

/** An agent as the alert names it: its label, or its mailbox directory when the state had none. */
const quoted = (p: Pending): string => (p.label === undefined ? p.mailbox : `"${p.label}"`);

class Alerts implements JournalAlerts {
  readonly #d: JournalAlertsDeps;
  #guard: LifecycleGuard | undefined;
  /** The last batch was active; undefined before the first batch. */
  #following: boolean | undefined;
  /** The journal was followed at some point in this session. */
  #followedOnce = false;
  /** The current episode's window; undefined between episodes. */
  #episode: TimerHandle | undefined;
  /** The wait before an inactive journal is alerted; undefined while followed or once alerted. */
  #inactiveWait: TimerHandle | undefined;
  readonly #stats: JournalAlertsStats = { unannounced: 0, unattributed: 0, alerts: 0, inactive: 0 };
  /** Each in-scope mailbox as the last scan saw it, by directory name. */
  #states: Map<string, Seen> | undefined;
  #lastScanAt: number | undefined;
  /** Notices heard since the last scan, by mailbox and kind: when last heard. */
  readonly #heard = new Map<string, Map<string, number>>();
  /** When a batch last said the journal may have missed something (reasons, incomplete, inactive). */
  #taintAt: number | undefined;
  #pending: Pending[] = [];

  constructor(deps: JournalAlertsDeps) {
    this.#d = deps;
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.#guard || signal?.aborted) return;
    const { clock, logger, follower, reconcile } = this.#d;
    const guard = new LifecycleGuard("journal-alerts", clock, logger);
    this.#guard = guard;
    guard.own(follower.subscribe(guard.callback((b: JournalBatch) => this.#hear(b))));
    guard.own(reconcile.subscribe(guard.callback((s: ReconcileScan) => this.#scanned(s))));
  }

  async stop(): Promise<void> {
    const guard = this.#guard;
    this.#guard = undefined;
    this.#episode = undefined;
    this.#inactiveWait = undefined;
    guard?.dispose();
  }

  stats(): JournalAlertsStats {
    return { ...this.#stats };
  }

  // -- the follower -----------------------------------------------------------------------------

  #hear(batch: JournalBatch): void {
    const following = batch.active;
    if (!following || !batch.complete || batch.reconcile.length > 0) this.#taintAt = batch.at;
    if (this.#following !== following) {
      if (!following && this.#followedOnce) this.#waitInactive();
      else if (following && this.#followedOnce) {
        this.#inactiveWait?.cancel();
        this.#inactiveWait = undefined;
        this.#info("journal: the change journal is followed again");
      }
      if (following) this.#followedOnce = true;
      this.#following = following;
    }
    if (!following) return;
    for (const changed of batch.changed) {
      let kinds = this.#heard.get(changed.mailbox);
      if (!kinds) this.#heard.set(changed.mailbox, (kinds = new Map()));
      for (const kind of changed.kinds) kinds.set(kind, batch.at);
    }
    if (this.#pending.length > 0) this.#settle(this.#d.clock.now());
  }

  /** Alerts when the journal is still not followed journal.reconcileMs from now. */
  #waitInactive(): void {
    const guard = this.#guard;
    if (!guard || guard.disposed) return;
    this.#info(
      "journal: the change journal is not followed; the reconcile scan delivers meanwhile",
    );
    this.#inactiveWait?.cancel();
    this.#inactiveWait = guard.setTimeout(() => {
      this.#inactiveWait = undefined;
      if (this.#following !== false) return;
      this.#stats.inactive += 1;
      this.#alert(
        "pelegate: the mailbox change journal has not been followed for journal.reconcileMs (its marker is unreadable, not ready or of another major version: a migration is under way, or another pelegate version changed it). Results and messages from agents are found by the reconcile scan alone meanwhile, up to journal.reconcileMs late. If this lasts, update pelegate in every session that shares this data root.",
      );
    }, this.#d.settings.journal.reconcileMs);
  }

  // -- the reconcile scan -------------------------------------------------------------------------

  #scanned(scan: ReconcileScan): void {
    const now = scan.at;
    // What the previous interval left unexplained is judged before this scan's notices are pruned.
    if (this.#pending.length > 0) this.#settle(now);
    const states = new Map<string, Seen>();
    for (const entry of scan.entries)
      states.set(dirName(entry.mailbox), {
        state: JSON.stringify(entry.state),
        label: entry.state.label,
      });
    const unreadable = new Set(scan.issues.map((issue) => dirName(issue.mailbox)));
    for (const mailbox of unreadable) if (!states.has(mailbox)) states.set(mailbox, {});
    const previous = this.#states;
    // A truncated issue list may leave out a mailbox it could not read: nothing unlisted is removed.
    const truncated = scan.issues.length >= this.#d.settings.mailbox.issueLimit;
    const vanished: string[] = [];
    for (const [mailbox, seen] of previous ?? []) {
      const listed = states.get(mailbox);
      if (listed?.state !== undefined) continue;
      if (listed !== undefined || truncated) states.set(mailbox, seen);
      else vanished.push(mailbox);
    }
    const since = this.#lastScanAt;
    // A scan after a gap, a failed or inactive poll, a reason or this process's own drops does not
    // count (section 7.2): a lost notice and an older writer look the same, and the scan covers both.
    const counts =
      previous !== undefined &&
      since !== undefined &&
      (this.#taintAt === undefined || this.#taintAt < since) &&
      !scan.triggers.includes("reason") &&
      !scan.triggers.includes("recovery");
    if (counts) {
      for (const [mailbox, seen] of states) {
        // Unread now: carried over above, or first seen unreadable, so there is nothing to compare.
        if (seen.state === undefined) continue;
        const before = previous.get(mailbox);
        if (before === undefined) this.#compare(mailbox, seen.label, "created", since, now);
        else if (before.state !== undefined && before.state !== seen.state)
          this.#compare(mailbox, seen.label, "state", since, now);
      }
      for (const mailbox of vanished) {
        const before = previous.get(mailbox);
        // Never read: its removal is no state change this comparison could have seen.
        if (before?.state !== undefined)
          this.#compare(mailbox, before.label, "removed", since, now);
      }
    }
    this.#states = states;
    this.#lastScanAt = now;
    // What explains this scan's changes has been looked at; later notices are the next interval's.
    for (const [mailbox, kinds] of this.#heard) {
      for (const [kind, at] of kinds) if (at <= now) kinds.delete(kind);
      if (kinds.size === 0) this.#heard.delete(mailbox);
    }
  }

  #compare(
    mailbox: string,
    label: string | undefined,
    change: ScanChange,
    since: number,
    at: number,
  ): void {
    if (this.#explained(mailbox, change)) return;
    this.#pending.push({ mailbox, label, change, since, at, unexplained: false });
  }

  #explained(mailbox: string, change: ScanChange): boolean {
    const kinds = this.#heard.get(mailbox);
    if (kinds) for (const kind of kinds.keys()) if (noticeExplains(kind, change)) return true;
    return false;
  }

  /** Judges every pending change whose grace, or whose wait for a published drop, has ended. */
  #settle(now: number): void {
    const { noticeGraceMs } = this.#d.settings.journal;
    const wait = unannouncedWaitMs(this.#d.settings);
    const kept: Pending[] = [];
    const found: Pending[] = [];
    /** Per interval start: whether a failing or dead writer excuses its misses (one registry read). */
    const excused = new Map<number, boolean>();
    for (const p of this.#pending) {
      // A notice heard before the next scan explains the change at either stage; once that scan
      // has run, the notices heard are its own interval's.
      if (this.#lastScanAt === p.at && this.#explained(p.mailbox, p.change)) continue;
      const tainted = this.#taintAt !== undefined && this.#taintAt >= p.since;
      if (!p.unexplained) {
        if (now - p.at < noticeGraceMs) {
          kept.push(p);
          continue;
        }
        if (!excused.has(p.since)) excused.set(p.since, this.#writerFailedOrDied(p.since));
        if (tainted || excused.get(p.since) === true) {
          this.#stats.unattributed += 1;
          continue;
        }
        p.unexplained = true;
      }
      if (tainted) {
        this.#stats.unattributed += 1;
        continue;
      }
      if (now - p.at < wait) {
        kept.push(p);
        continue;
      }
      found.push(p);
    }
    this.#pending = kept;
    if (found.length > 0) this.#unannounced(found);
  }

  /** Records changes no notice announced; the first of an episode raises the alert. */
  #unannounced(found: readonly Pending[]): void {
    const guard = this.#guard;
    if (!guard || guard.disposed) return;
    for (const p of found) {
      this.#stats.unannounced += 1;
      this.#info(
        `journal: a reconcile scan found a change to agent ${quoted(p)} that no notice announced (an older pelegate version writing?)`,
        { label: p.label, mailbox: p.mailbox, change: p.change },
      );
    }
    // TODO(#320): the alert below, and the episode that limits it (journal.quietWindowMs), exist
    // only for processes that predate the hard cut; remove them a version or two after `journal`
    // ships. The comparison stays, as the log line above and the `unannounced` counter: a change no
    // notice announced is worth recording when no older version can be writing (a lost notice, a
    // writer outside the store).
    const window = this.#d.settings.journal.quietWindowMs;
    const raise = this.#episode === undefined;
    this.#episode?.cancel();
    this.#episode = guard.setTimeout(() => {
      this.#episode = undefined;
    }, window);
    if (!raise) return;
    this.#stats.alerts += 1;
    const agents = [...new Set(found.map(quoted))].join(", ");
    this.#alert(
      `pelegate: a process that does not announce its writes changed agent ${agents} in this data root: most likely that agent, still running from before pelegate was updated, or another session on an older pelegate version. Its changes reach this session only through the reconcile scan, up to journal.reconcileMs late. Restart such agents and update pelegate in every session that shares this data root; older versions are not supported beside this one. This alert is not repeated until journal.quietWindowMs passes with no such change.`,
    );
  }

  #writerFailedOrDied(since: number): boolean {
    try {
      return this.#d.attribution?.writerFailedOrDied(since) ?? false;
    } catch {
      return false;
    }
  }

  #alert(text: string): void {
    try {
      this.#d.notifier.alert(text, "warning");
    } catch (error) {
      try {
        this.#d.logger.warn(
          `journal: an alert could not be shown (${error instanceof Error ? error.message : String(error)}): ${text}`,
        );
      } catch {}
    }
  }

  #info(message: string, fields?: Record<string, unknown>): void {
    try {
      this.#d.logger.info(message, fields);
    } catch {}
  }
}
