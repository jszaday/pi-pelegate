import { count, ms, section } from "../fields.ts";

export const healthSection = section({
  inactivityMs: ms({
    default: 600000,
    minimum: 10000,
    maximum: 86400000,
    description: "Child silence after which the owner is alerted.",
    po: true,
  }),
  activityRefreshDivisor: count({
    default: 10,
    minimum: 2,
    maximum: 1000,
    description:
      "A working child refreshes its last-activity time at most once per inactivityMs divided by this (60 s at the defaults), instead of on every pulse. The inactivity alert may therefore fire that much early.",
  }),
  handoffAttentionAfterMs: ms({
    default: 600000,
    minimum: 10000,
    maximum: 86400000,
    description: "Time an unanswered handoff may wait before attention is raised.",
    po: true,
  }),
  blockedAttentionMs: ms({
    default: 120000,
    minimum: 5000,
    maximum: 3600000,
    description:
      "Time a child may sit blocked at a prompt before the owner is notified with a screen excerpt.",
  }),
  staleScanMs: ms({
    default: 30000,
    minimum: 1000,
    maximum: 600000,
    description:
      "Interval of the periodic health scan: the attention checks (stale progress, a blocked prompt, the spend ceilings) and the reconcile of dead terminals, over the agent views on show. It lists the mailboxes only as a backstop, while the last listing failed or when no reconcile scan has reached the status view for journal.reconcileMs plus this interval; changes no notice named are found by the reconcile scan.",
  }),
  attentionRepeatMinMs: ms({
    default: 60000,
    minimum: 1000,
    maximum: 3600000,
    description:
      "Smallest interval between repeated attention alerts. Must not exceed attentionFirstRepeatMs.",
  }),
  attentionFirstRepeatMs: ms({
    default: 300000,
    minimum: 1000,
    maximum: 3600000,
    description: "Delay before the first repeat of an attention alert.",
  }),
  attentionRepeatDivisor: count({
    default: 1,
    minimum: 1,
    maximum: 16,
    description:
      "Each repeat of an unresolved attention alert comes after the previous interval divided by this, but never sooner than attentionRepeatMinMs. 1 (the default) keeps the interval constant, so repeats do not bunch together; the owner can defer a reminder with defer_agent, and interrupt_agent reaches a busy child sooner than a faster reminder would.",
  }),
  attentionMaxAlerts: count({
    default: 5,
    minimum: 0,
    maximum: 1000,
    description:
      "Most alerts, the first included, for one unresolved attention episode (stale, handoff, interrupt, blocked or spend). The last one says so and points to list_agents; the condition itself stays visible there. 0 repeats without limit.",
  }),
  holderLossBurstMs: ms({
    default: 2000,
    minimum: 100,
    maximum: 60000,
    description:
      "Children whose terminals finish with a holder-loss reason (holder lost, server stop, host shutdown, stopped by restart) within this window are reported to the owner as one notice.",
  }),
  attentionMaxListed: count({
    default: 10,
    minimum: 1,
    maximum: 100,
    description:
      "Most agents or session files listed in one attention or recovery notice; the rest are counted.",
  }),
});
