// Token and cost usage as text, in the format of pi's own footer (pi 1.8.0
// modes/interactive/components/footer.js: `formatTokens` and the stats line
// `↑input ↓output Rcache-read Wcache-write $cost`). Shared by the status widgets and the tools.
//
// Decisions:
// - Unknown usage renders as "" (nothing), never as 0: an agent that publishes no usage is not an
//   agent that used nothing.
// - Known usage always renders something: `↑` and `↓` are always shown, R and W only when
//   nonzero (as pi does), and the cost always, so a free or subscription model reads `$0.000`.
// - pi's cache-hit percentage (CH) needs the latest message's split, which a cumulative total does
//   not carry, so it is left out.

import type { UsageTotals } from "../ports/records.ts";
import type { UsageDisplay } from "../settings/sections/ui.ts";
import { formatTokens } from "../kinds/tokens.ts";

// Kept exported for the `@jszaday/pelegate/presentation/usage` subpath (no in-repo importer).
export { formatTokens };

const COST_DIGITS = 3; // pelegate-protocol: pi's footer prints cost with three decimals

/** `$0.157`. */
export function formatCost(cost: number): string {
  return `$${cost.toFixed(COST_DIGITS)}`;
}

/** `↑8 ↓769 R51k W26k`. */
export function formatUsageTokens(usage: UsageTotals): string {
  return [
    `↑${formatTokens(usage.input)}`,
    `↓${formatTokens(usage.output)}`,
    ...(usage.cacheRead ? [`R${formatTokens(usage.cacheRead)}`] : []),
    ...(usage.cacheWrite ? [`W${formatTokens(usage.cacheWrite)}`] : []),
  ].join(" ");
}

/** Usage in the given display mode; "" when the usage is unknown or the mode is `off`. */
export function formatUsage(usage: UsageTotals | undefined, mode: UsageDisplay): string {
  if (usage === undefined || mode === "off") return "";
  if (mode === "cost") return formatCost(usage.cost);
  if (mode === "tokens") return formatUsageTokens(usage);
  return `${formatUsageTokens(usage)} ${formatCost(usage.cost)}`;
}

/**
 * `, usage ↑8 ↓769 $0.157, with its descendants ↑20 ↓2.1k $0.410` for the tools; "" when neither
 * is known. Input, output, cache read (R), cache write (W) in tokens, then cost.
 */
export function usageClause(agent: { usage?: UsageTotals; treeUsage?: UsageTotals }): string {
  const own = formatUsage(agent.usage, "both");
  const tree = formatUsage(agent.treeUsage, "both");
  const parts = [
    ...(own ? [`usage ${own}`] : []),
    ...(tree && tree !== own ? [`with its descendants ${tree}`] : []),
  ];
  return parts.length > 0 ? `, ${parts.join(", ")}` : "";
}
