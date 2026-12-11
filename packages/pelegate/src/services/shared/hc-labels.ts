// The hc labels every pelegate terminal carries (design section 4.3). They are written atomically
// by terminal.run, so recovery can reconcile by label even when the owner crashed before it
// recorded the terminal id (amendment A9, S1).

import type { HcLabels } from "../../ports/hc.ts";

export const LABEL_RUN = "pelegate.run";
export const LABEL_OWNER = "pelegate.owner";
export const LABEL_SCOPE = "pelegate.scope";
export const LABEL_LABEL = "pelegate.label";

export interface AgentLabelValues {
  runId: string;
  ownerSessionId: string;
  scopeId: string;
  label: string;
}

export function agentLabels(values: AgentLabelValues): HcLabels {
  return {
    [LABEL_RUN]: values.runId,
    [LABEL_OWNER]: values.ownerSessionId,
    [LABEL_SCOPE]: values.scopeId,
    [LABEL_LABEL]: values.label,
  };
}

/** The parsed set, or `undefined` when any of the four labels is missing or empty. */
export function readAgentLabels(labels: HcLabels | undefined): AgentLabelValues | undefined {
  const runId = labels?.[LABEL_RUN];
  const ownerSessionId = labels?.[LABEL_OWNER];
  const scopeId = labels?.[LABEL_SCOPE];
  const label = labels?.[LABEL_LABEL];
  if (!runId || !ownerSessionId || !scopeId || !label) return undefined;
  return { runId, ownerSessionId, scopeId, label };
}
