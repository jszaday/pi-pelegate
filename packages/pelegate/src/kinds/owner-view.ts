// What a Claude Code owner publishes about its own children for `pelegate status-line` (#79): one
// small file per owner, written by the owner's MCP server from its status tracker (the source of
// list_agents), read by a fresh process each time Claude Code refreshes its status line.
//
// Decisions:
// - The states are the tracker's own; the command derives nothing. The line is behind list_agents by
//   at most `ui.statusLineWriteMs`, or for as long as the file cannot be written (logged) or another
//   live owner holds it.
// - An agent that ended without finishing is `exited`, as list_agents says. The widget's state is
//   `settling` until its result is delivered, which would hide the failure for as long as it shows.
// - The file carries the display setting, because loading the settings (typebox) costs the command
//   more than everything else it does.
// - Pure and without typebox, like patterns.ts. A file that does not hold exactly this shape is not
//   shown at all. A label must match LABEL_PATTERN, so it is short, one line and printable ASCII, and
//   its width is its length.

import type { PresentationState } from "../ports/services.ts";
import { LABEL_PATTERN } from "./patterns.ts";

/** The widget's states and `exited`, list_agents' word for an agent whose terminal ended. */
export type OwnerViewState = PresentationState | "exited";

export interface OwnerViewAgent {
  label: string;
  state: OwnerViewState;
  /** When its first request was written (epoch ms). */
  startedAt?: number;
}

export interface OwnerView {
  version: 1;
  /** The process that writes the file; when it is gone, nothing keeps the file true. */
  pid: number;
  /** How often the owner renews the file's time, in ms; a file much older than that has no owner. */
  refreshMs: number;
  /** `ui.statusLineMaxAgents` of the owner. */
  maxAgents: number;
  agents: OwnerViewAgent[];
}

/** Every state, those that need the owner first: the order of the line. */
export const STATES_BY_ATTENTION = Object.keys({
  exited: true,
  lost: true,
  blocked: true,
  unknown: true,
  settling: true,
  starting: true,
  working: true,
  done: true,
} satisfies Record<OwnerViewState, true>) as readonly OwnerViewState[];

const LABEL = new RegExp(LABEL_PATTERN);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

function parseAgent(value: unknown): OwnerViewAgent | undefined {
  if (!isRecord(value)) return undefined;
  const { label, startedAt } = value;
  const state = STATES_BY_ATTENTION.find((known) => known === value.state);
  if (typeof label !== "string" || !LABEL.test(label) || state === undefined) return undefined;
  if (startedAt !== undefined && !isCount(startedAt)) return undefined;
  return { label, state, ...(startedAt === undefined ? {} : { startedAt }) };
}

/** The view in `text`, or undefined when it is anything else. Never throws. */
export function parseOwnerView(text: string): OwnerView | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value.version !== 1) return undefined;
  const { pid, refreshMs, maxAgents } = value;
  if (!isCount(refreshMs) || refreshMs === 0) return undefined;
  if (!isCount(pid) || pid === 0 || !isCount(maxAgents) || !Array.isArray(value.agents))
    return undefined;
  const agents = value.agents.map(parseAgent);
  if (!agents.every((agent) => agent !== undefined)) return undefined;
  return { version: 1, pid, refreshMs, maxAgents, agents };
}
