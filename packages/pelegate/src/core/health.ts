// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: inactivity, handoff-overdue and interrupt-overdue attention and the repeat schedule from agent-controller.ts, as pure functions of timestamps and health.* settings.
//
// Health attention. `now` is always an argument (Clock.now() at the call site); nothing here
// reads a clock or sets a timer. The caller keeps one AttentionReminder per run and passes it in.

import type { InterruptRecovery, Liveness, PresentationState } from "../ports/services.ts";
import type { Settings } from "../settings/schema.ts";

export type HealthSettings = Pick<
  Settings["health"],
  | "inactivityMs"
  | "handoffAttentionAfterMs"
  | "attentionRepeatMinMs"
  | "attentionFirstRepeatMs"
  | "attentionRepeatDivisor"
  | "attentionMaxAlerts"
>;

/**
 * What was last sent for a run: the condition episode, how many alerts it has had, and when the
 * next repeat is due. `nextAt` is Infinity after the episode's last allowed alert.
 */
export interface AttentionReminder {
  episode: string;
  intervalMs: number;
  nextAt: number;
  /** Alerts sent for this episode, the first included. */
  count: number;
}

/** True when nothing was sent for this episode yet, or its repeat time has come. */
export function attentionDue(
  reminder: AttentionReminder | undefined,
  episode: string,
  now: number,
): boolean {
  return reminder?.episode !== episode || now >= reminder.nextAt;
}

/**
 * Interval until the next repeat. The first alert of an episode repeats after
 * `attentionFirstRepeatMs`; each later repeat comes after the previous interval divided by
 * `attentionRepeatDivisor`, never sooner than `attentionRepeatMinMs`. When the alert about to be
 * sent is the episode's `attentionMaxAlerts`-th (0 = unbounded), the result is Infinity: there is
 * no next repeat, and the notice says it is the last one (herdsman #1285).
 */
export function nextAttentionInterval(
  reminder: AttentionReminder | undefined,
  episode: string,
  settings: HealthSettings,
): number {
  const sending = reminder?.episode === episode ? reminder.count + 1 : 1;
  if (settings.attentionMaxAlerts > 0 && sending >= settings.attentionMaxAlerts) return Infinity;
  return reminder?.episode === episode
    ? Math.max(settings.attentionRepeatMinMs, reminder.intervalMs / settings.attentionRepeatDivisor)
    : settings.attentionFirstRepeatMs;
}

/**
 * The reminder to store after an alert was sent at `sentAt`. `previous` is the reminder stored
 * before this alert (undefined if none); it is required so that no caller can reset the episode's
 * alert count, which is what bounds the repeats.
 */
export function recordAttention(
  sentAt: number,
  episode: string,
  intervalMs: number,
  previous: AttentionReminder | undefined,
): AttentionReminder {
  const count = previous?.episode === episode ? previous.count + 1 : 1;
  return { episode, intervalMs, nextAt: sentAt + intervalMs, count };
}

/**
 * The reminder after the owner defers this run's attention for `deferMs`: no reminder is due until
 * `now + deferMs` at the earliest, and an already-later `nextAt` is kept. The episode and its alert
 * count are unchanged, so the `attentionMaxAlerts` cap still bounds a stuck child; a defer only
 * pushes the next reminder out, it does not restart the episode.
 */
export function deferReminder(
  reminder: AttentionReminder,
  now: number,
  deferMs: number,
): AttentionReminder {
  return { ...reminder, nextAt: Math.max(reminder.nextAt, now + deferMs) };
}

export const staleEpisode = (requestId: string | undefined, lastActivityAt: number | undefined) =>
  `stale:${requestId}:${lastActivityAt}`;
export const handoffEpisode = (requestId: string) => `handoff:${requestId}`;
export const interruptEpisode = (
  activeRequestId: string | undefined,
  recovery: Pick<InterruptRecovery, "request_id" | "phase">,
) => ["interrupt", activeRequestId, recovery.request_id, recovery.phase].join(":");

export interface InactivityFacts {
  liveness: Liveness;
  presentation: PresentationState;
  activeRequestId?: string;
  lastActivityAt?: number;
  pendingAskId?: string;
  /** A tool call is held for the owner's decision (#235): the child waits for the owner, it is not silent. */
  pendingApprovalId?: string;
  /** An interrupt is being recovered (pending marker or unacknowledged interrupt record). */
  interruptPending: boolean;
  /** A result for the active request already exists. */
  resultPending: boolean;
}

/**
 * Herdsman's stale rule: a live, working agent with an active request, no pending ask, pending
 * approval or interrupt and no result, whose last activity is at least `health.inactivityMs` old. A future
 * timestamp (clock skew) is never stale.
 */
export function inactivity(
  facts: InactivityFacts,
  now: number,
  settings: Pick<HealthSettings, "inactivityMs">,
): { stale: true; inactiveMs: number } | { stale: false } {
  const { lastActivityAt } = facts;
  if (
    facts.liveness !== "live" ||
    facts.presentation !== "working" ||
    !facts.activeRequestId ||
    facts.pendingAskId ||
    facts.pendingApprovalId ||
    facts.interruptPending ||
    facts.resultPending ||
    lastActivityAt === undefined ||
    lastActivityAt > now ||
    now - lastActivityAt < settings.inactivityMs
  )
    return { stale: false };
  return { stale: true, inactiveMs: now - lastActivityAt };
}

/** An owner-to-child record the child has not acknowledged. */
export interface UnacknowledgedRecord {
  id: string;
  kind: string;
  createdAt: number;
  /** For an interrupt: the assignment already has a result, so the interrupt is moot. */
  moot?: boolean;
}

/** True when the record is old enough that the owner should hear about it. */
export function handoffOverdue(
  record: UnacknowledgedRecord,
  now: number,
  settings: Pick<HealthSettings, "handoffAttentionAfterMs">,
): boolean {
  return (
    !record.moot &&
    record.createdAt <= now &&
    now - record.createdAt >= settings.handoffAttentionAfterMs
  );
}

export type HealthCondition = "interrupt" | "handoff" | "stale";

export interface HealthInput extends InactivityFacts {
  interruptRecovery?: InterruptRecovery;
  unacknowledged?: UnacknowledgedRecord;
}

export type HealthAssessment =
  /** Nothing needs attention: drop the stored reminder. */
  | { condition: "none" }
  | {
      condition: HealthCondition;
      episode: string;
      /** False while the repeat schedule says to wait. */
      due: boolean;
      /** Interval to store with `recordAttention` if the alert is sent. */
      intervalMs: number;
      /** Pending time or inactivity, for the alert text. */
      pendingMs: number;
    };

/**
 * Picks the one condition to report, in herdsman's order: an overdue interrupt, then an overdue
 * handoff, then inactivity, and applies the repeat schedule to it.
 */
export function assessHealth(
  input: HealthInput,
  reminder: AttentionReminder | undefined,
  now: number,
  settings: HealthSettings,
): HealthAssessment {
  const schedule = (condition: HealthCondition, episode: string, pendingMs: number) => ({
    condition,
    episode,
    due: attentionDue(reminder, episode, now),
    intervalMs: nextAttentionInterval(reminder, episode, settings),
    pendingMs,
  });
  const recovery = input.interruptRecovery;
  if (recovery?.overdue)
    return schedule(
      "interrupt",
      interruptEpisode(input.activeRequestId, recovery),
      recovery.pending_ms,
    );
  if (input.unacknowledged && handoffOverdue(input.unacknowledged, now, settings))
    return schedule(
      "handoff",
      handoffEpisode(input.unacknowledged.id),
      now - input.unacknowledged.createdAt,
    );
  const stale = inactivity(
    { ...input, interruptPending: input.interruptPending || recovery !== undefined },
    now,
    settings,
  );
  if (stale.stale)
    return schedule(
      "stale",
      staleEpisode(input.activeRequestId, input.lastActivityAt),
      stale.inactiveMs,
    );
  return { condition: "none" };
}
