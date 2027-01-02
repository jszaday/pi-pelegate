// Owner tool: defer one agent's attention reminders for a chosen number of minutes (#545).
// Owner-local state only: the child, its mailbox and its work are untouched, and the defer is
// forgotten by a /reload, like every in-memory reminder (see #41).

import { Type } from "typebox";
import { LABEL_PATTERN } from "../kinds/patterns.ts";
import type { DeferAttentionResult } from "../ports/services.ts";
import type { ToolDef } from "../ports/tool.ts";
import { fromOutcome, invalidParameter } from "../presentation/format.ts";

const LABEL_RE = new RegExp(LABEL_PATTERN);
const LABEL_CHOICES =
  "lowercase letters, digits, `_` and `-`, starting with a letter, at most 32 characters";

const deferParameters = Type.Object(
  {
    agent: Type.String({
      minLength: 1,
      description: "Label of a live agent you directly own, as shown by list_agents.",
    }),
    minutes: Type.Integer({
      minimum: 1,
      description: "Whole minutes to hold off this agent's attention reminders.",
    }),
  },
  { additionalProperties: false },
);

export const deferAgent: ToolDef<typeof deferParameters> = {
  name: "defer_agent",
  label: "defer agent reminders",
  description: "Defer a live direct agent's attention reminders for a chosen number of minutes.",
  promptSnippet: undefined,
  promptGuidelines: [
    "Defer only when you have read the reminder and it changes nothing you will do; to reach a busy agent sooner, use interrupt_agent.",
  ],
  parameters: deferParameters,
  async execute(params, ctx) {
    if (!LABEL_RE.test(params.agent)) return invalidParameter("agent", params.agent, LABEL_CHOICES);
    if (!Number.isInteger(params.minutes) || params.minutes < 1)
      return invalidParameter(
        "minutes",
        String(params.minutes),
        "a positive whole number of minutes",
      );
    return fromOutcome(
      await ctx.services.status.deferAttention(params.agent, params.minutes),
      (r: DeferAttentionResult) => ({
        text:
          r.deferred > 0
            ? `Attention reminders for agent "${r.label}" are deferred for ${r.minutes} minute${r.minutes === 1 ? "" : "s"}.`
            : `Agent "${r.label}" has no outstanding reminder, so nothing was deferred; a new condition still alerts.`,
        details: {
          label: r.label,
          minutes: r.minutes,
          deferred: r.deferred,
          nextReminderAt: r.nextReminderAt,
        },
      }),
    );
  },
};
