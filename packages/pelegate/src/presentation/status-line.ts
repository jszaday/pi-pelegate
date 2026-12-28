// The one line `pelegate status-line` prints: `api lost 3m 2s · db blocked 40s · +8: 7 working, 1 done`.
//
// Decisions:
// - The states keep the words of the status widget.
// - What needs the owner comes first (STATES_BY_ATTENTION), then the longest running. Agents that do
//   not fit are counted by state: whole agents are dropped, never cut. A terminal too narrow for the
//   counts gets the number of agents, or nothing.

import { STATES_BY_ATTENTION, type OwnerView, type OwnerViewAgent } from "../kinds/owner-view.ts";

const MS_PER_SECOND = 1000; // pelegate-protocol: unit conversion
const SECONDS_PER_MINUTE = 60; // pelegate-protocol: unit conversion
const MINUTES_PER_HOUR = 60; // pelegate-protocol: unit conversion
const CLAUDE_MARGIN_COLS = 4; // pelegate-protocol: columns Claude Code asks a status line to leave free
const SEPARATOR = " · ";

/** `42s`, `3m 2s`, `1h 5m`, as in the status widget; "" when the start is unknown or in the future. */
export function age(startedAt: number | undefined, now: number): string {
  if (startedAt === undefined || now < startedAt) return "";
  const seconds = Math.floor((now - startedAt) / MS_PER_SECOND);
  if (seconds < SECONDS_PER_MINUTE) return `${seconds}s`;
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
  if (minutes < MINUTES_PER_HOUR) return `${minutes}m ${seconds % SECONDS_PER_MINUTE}s`;
  return `${Math.floor(minutes / MINUTES_PER_HOUR)}h ${minutes % MINUTES_PER_HOUR}m`;
}

const byAttention = (a: OwnerViewAgent, b: OwnerViewAgent): number =>
  STATES_BY_ATTENTION.indexOf(a.state) - STATES_BY_ATTENTION.indexOf(b.state) ||
  (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) ||
  a.label.localeCompare(b.label);

/** `6 working, 2 done`. */
function counts(agents: readonly OwnerViewAgent[]): string {
  return STATES_BY_ATTENTION.map((state) => ({
    state,
    count: agents.filter((agent) => agent.state === state).length,
  }))
    .filter(({ count }) => count > 0)
    .map(({ state, count }) => `${count} ${state}`)
    .join(", ");
}

/** The line for a terminal of `columns` (undefined: unknown, not limited); "" with nothing to show. */
export function statusLineText(
  view: Pick<OwnerView, "agents" | "maxAgents">,
  now: number,
  columns?: number,
): string {
  const agents = [...view.agents].sort(byAttention);
  if (agents.length === 0) return "";
  const width = columns === undefined ? Infinity : columns - CLAUDE_MARGIN_COLS;
  const items = agents.map((a) => [a.label, a.state, age(a.startedAt, now)].join(" ").trimEnd());
  for (let shown = Math.min(view.maxAgents, agents.length); shown > 0; shown--) {
    const rest = agents.slice(shown);
    const line = [
      ...items.slice(0, shown),
      ...(rest.length > 0 ? [`+${rest.length}: ${counts(rest)}`] : []),
    ].join(SEPARATOR);
    if (line.length <= width) return line;
  }
  const total = `${agents.length} agent${agents.length === 1 ? "" : "s"}`;
  return [`${total}: ${counts(agents)}`, total].find((line) => line.length <= width) ?? "";
}
