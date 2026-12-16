// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: a usage column (dropped after elapsed, before context), depth-first row collapse under the height cap, only the row, header and breadcrumb helpers the two status widgets call, with paneId renamed terminalId, pi-tui measuring replaced by ./text-width.ts, numeric literals moved to settings, and focus, git, execution and mouse-hit code removed.

/* oxlint-disable no-control-regex -- terminal escape and control-character handling is the point of this file */
import type {
  AgentViewRow,
  BreadcrumbSegment,
  InterruptRecovery,
  LocalActivity,
  PresentationState,
} from "@jszaday/pelegate/ports/services";
import type { BackgroundTaskSummary } from "@jszaday/pelegate/ports/records";
import { formatUsage } from "@jszaday/pelegate/presentation/usage";
import { UI_LAYOUT, type UsageDisplay } from "@jszaday/pelegate/settings/sections/ui";
import { truncateToWidth, visibleWidth } from "./text-width.ts";

/** The theme calls the widgets use; pi's `Theme` satisfies it. */
export interface UiTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

/** The ui settings the row layout reads. */
export interface RowLayoutSettings {
  taskMaxChars: number;
  minTaskCols: number;
  /** Absent: no usage column (herdsman's layout). */
  usageDisplay?: UsageDisplay;
}

const MS_PER_SECOND = 1000; // pelegate-protocol: unit conversion
const SECONDS_PER_MINUTE = 60; // pelegate-protocol: unit conversion
const MINUTES_PER_HOUR = 60; // pelegate-protocol: unit conversion
const COLUMN_GAP = "  ";
/** One level of tree connector ("└─ ", "├─ ", "│  " or "   "). */
const TREE_MARK = "└─ ";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_LENGTH = SPINNER.length;

type LifecyclePresentationState = PresentationState | "idle" | "done";

const LIFECYCLE = {
  idle: ["○", "idle"],
  working: ["●", "working"],
  blocked: ["◐", "blocked"],
  settling: ["◌", "settling"],
  starting: ["◌", "starting"],
  done: ["○", "done"],
  unknown: ["?", "unknown"],
  lost: ["×", "lost"],
} as const;

function lifecycleLabel(state: LifecyclePresentationState): string {
  const [marker, label] = LIFECYCLE[state];
  return `${marker} ${label}`;
}

function lifecycleMarker(state: LifecyclePresentationState): string {
  return LIFECYCLE[state][0];
}

function attentionLabel(state: LifecyclePresentationState): string {
  return state === "blocked" || state === "unknown" || state === "lost" ? state : "";
}

export const animates = (state: PresentationState) => state === "working" || state === "starting";

const STATE_COLOR: Record<string, string> = {
  [lifecycleLabel("working")]: "success",
  [lifecycleLabel("blocked")]: "warning",
  [lifecycleLabel("settling")]: "accent",
  [lifecycleLabel("starting")]: "accent",
  [lifecycleLabel("unknown")]: "warning",
  [lifecycleLabel("lost")]: "error",
};

function lifecycleColor(state: LifecyclePresentationState): string {
  return STATE_COLOR[lifecycleLabel(state)] ?? "muted";
}

function interruptRecoveryLabel(recovery: Pick<InterruptRecovery, "phase" | "overdue">): string {
  const phase =
    recovery.phase === "awaiting_ack"
      ? "acknowledgement"
      : recovery.phase === "awaiting_settlement"
        ? "settlement"
        : "continuation";
  return `interrupt ${recovery.overdue ? "overdue" : "pending"}: ${phase}`;
}

export function formatElapsed(startedAt: number | undefined, now: number): string | undefined {
  if (
    !Number.isFinite(startedAt) ||
    !Number.isFinite(now) ||
    startedAt === undefined ||
    startedAt < 0 ||
    now < startedAt
  )
    return undefined;
  const seconds = Math.floor((now - startedAt) / MS_PER_SECOND);
  if (seconds < SECONDS_PER_MINUTE) return `${seconds}s`;
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
  if (minutes < MINUTES_PER_HOUR) return `${minutes}m ${seconds % SECONDS_PER_MINUTE}s`;
  return `${Math.floor(minutes / MINUTES_PER_HOUR)}h ${minutes % MINUTES_PER_HOUR}m`;
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.floor(Math.max(0, milliseconds) / MS_PER_SECOND);
  if (seconds < SECONDS_PER_MINUTE) return `${seconds}s`;
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
  if (minutes < MINUTES_PER_HOUR) return `${minutes}m`;
  return `${Math.floor(minutes / MINUTES_PER_HOUR)}h ${minutes % MINUTES_PER_HOUR}m`;
}

/**
 * The one sanitizer for every AgentView string that reaches the terminal. Removes escape
 * sequences (7-bit CSI and OSC, 8-bit CSI U+009B), turns remaining control characters (C0, DEL,
 * C1 U+0080-U+009F) into spaces and collapses whitespace.
 */
export function sanitizeText(value: string): string {
  return value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\x1b\][^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)/gu, "")
    .replace(/\u009b[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Sanitizes, then cuts to `maxCharacters` with an ellipsis. */
export function collapseDisplayText(
  value: string | undefined,
  maxCharacters: number,
): string | undefined {
  if (value === undefined) return undefined;
  const normalized = sanitizeText(value);
  if (!normalized) return undefined;
  const characters = Array.from(normalized);
  return characters.length <= maxCharacters
    ? normalized
    : `${characters.slice(0, Math.max(0, maxCharacters - 1)).join("")}…`;
}

/** The snapshot with every string field sanitized. */
export function sanitizeSnapshot<
  T extends { agents: AgentViewRow[]; breadcrumb?: BreadcrumbSegment[]; ownTools?: string[] },
>(snapshot: T): T {
  const clean = (v: string | undefined) => (v === undefined ? undefined : sanitizeText(v));
  return {
    ...snapshot,
    agents: snapshot.agents.map((a) => ({
      ...a,
      label: sanitizeText(a.label),
      definition: sanitizeText(a.definition),
      ...(a.terminalId !== undefined ? { terminalId: clean(a.terminalId)! } : {}),
      ...(a.sessionId !== undefined ? { sessionId: clean(a.sessionId)! } : {}),
      ...(a.model !== undefined ? { model: clean(a.model)! } : {}),
      ...(a.thinking !== undefined ? { thinking: clean(a.thinking)! } : {}),
      ...(a.parentLabel !== undefined ? { parentLabel: clean(a.parentLabel)! } : {}),
      ...(a.task !== undefined ? { task: clean(a.task)! } : {}),
    })),
    ...(snapshot.breadcrumb
      ? {
          breadcrumb: snapshot.breadcrumb.map((b) => ({
            ...b,
            text: sanitizeText(b.text),
            ...(b.sessionId !== undefined ? { sessionId: clean(b.sessionId)! } : {}),
            ...(b.role !== undefined ? { role: clean(b.role)! } : {}),
          })),
        }
      : {}),
    ...(snapshot.ownTools ? { ownTools: snapshot.ownTools.map(sanitizeText) } : {}),
  };
}

export type StatusTreeRow = { agent: AgentViewRow; tree: string };

/** `moreFollows`: a "… more" line follows, so no top-level row is the last one. */
export function buildStatusTree(
  agents: readonly AgentViewRow[],
  moreFollows = false,
): StatusTreeRow[] {
  const byLabel = new Map(agents.map((agent) => [agent.label, agent]));
  const children = new Map<string, AgentViewRow[]>();
  const roots: AgentViewRow[] = [];
  for (const agent of agents) {
    if (!agent.parentLabel || !byLabel.has(agent.parentLabel)) roots.push(agent);
    else children.set(agent.parentLabel, [...(children.get(agent.parentLabel) ?? []), agent]);
  }
  const sort = (left: AgentViewRow, right: AgentViewRow) => left.label.localeCompare(right.label);
  roots.sort(sort);
  for (const siblings of children.values()) siblings.sort(sort);
  const rows: StatusTreeRow[] = [];
  const treeMarkLength = TREE_MARK.length;
  const visit = (agent: AgentViewRow, tree: string, ancestors: ReadonlySet<string>): void => {
    rows.push({ agent, tree });
    if (ancestors.has(agent.label)) return;
    const nextAncestors = new Set(ancestors).add(agent.label);
    const nested = children.get(agent.label) ?? [];
    nested.forEach((child, index) => {
      const last = index === nested.length - 1;
      visit(
        child,
        `${tree.slice(0, -treeMarkLength)}${tree.endsWith("└─ ") ? "   " : "│  "}${last ? "└─ " : "├─ "}`,
        nextAncestors,
      );
    });
  };
  roots.forEach((root, index) =>
    visit(root, index === roots.length - 1 && !moreFollows ? "└─ " : "├─ ", new Set()),
  );
  // Cyclic ancestry cannot be safely attached. Keep every such agent visible
  // as an explicit unresolved root instead of guessing its parent.
  const rendered = new Set(rows.map(({ agent }) => agent.label));
  agents
    .filter((agent) => !rendered.has(agent.label))
    .sort(sort)
    .forEach((agent) => rows.push({ agent, tree: "├─ " }));
  return rows;
}

function compactModelToken(model: string | undefined): string {
  return model?.split("/").at(-1) ?? "";
}

/** The spinner glyph for a frame; every glyph is one cell wide, so a layout does not depend on the frame. */
export const spinnerGlyph = (frame: number): string => SPINNER[frame % SPINNER_LENGTH]!;

function activityIndicator(
  state: PresentationState,
  frame: number,
  animate = true,
  glyph?: string,
): string {
  return animate && animates(state) ? (glyph ?? spinnerGlyph(frame)) : lifecycleMarker(state);
}

function padVisible(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

export type StatusRow = {
  label: string;
  terminalId?: string;
  sessionId?: string;
  tree: string;
  indicator: string;
  definition: string;
  agentLabel: string;
  state: string;
  ambientState: string;
  elapsed: string;
  model: string;
  thinking: string;
  context: string;
  usage: string;
  /** `bg: bg3 bg4 +2`: the agent's running background tasks; "" when none. */
  tasks: string;
  inactivity: string;
  task: string;
  /** Nesting depth in the tree: 0 for a top-level row. */
  depth: number;
};

export function buildStatusRows(
  agents: readonly AgentViewRow[],
  options: {
    now?: number;
    frame?: number;
    /** Drawn in place of the spinner glyph of an animating row (a layout cache fills in the frame). */
    glyph?: string;
    animate?: boolean;
    taskMaxChars: number;
    usageDisplay?: UsageDisplay;
  },
): StatusRow[] {
  return buildStatusTree(agents).map(({ agent, tree }) => {
    const inactivity =
      !agent.interruptRecovery && agent.stale && agent.inactiveMs !== undefined
        ? `inactive ${formatDuration(agent.inactiveMs)}`
        : "";
    return {
      label: agent.label,
      ...(agent.terminalId ? { terminalId: agent.terminalId } : {}),
      ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
      tree,
      indicator: activityIndicator(agent.state, options.frame ?? 0, options.animate, options.glyph),
      definition: agent.definition || "?",
      agentLabel: agent.label,
      state: lifecycleLabel(agent.state),
      ambientState: agent.interruptRecovery
        ? interruptRecoveryLabel(agent.interruptRecovery)
        : attentionLabel(agent.state),
      elapsed: options.now === undefined ? "" : (formatElapsed(agent.startedAt, options.now) ?? ""),
      model: compactModelToken(agent.model),
      thinking: agent.thinking ?? "",
      context: Number.isInteger(agent.contextPercent) ? `${agent.contextPercent}%` : "",
      usage: formatUsage(agent.usage, options.usageDisplay ?? "off"),
      tasks: agent.backgroundTasks ? taskCell(agent.backgroundTasks) : "",
      inactivity,
      task: collapseDisplayText(agent.task, options.taskMaxChars) ?? "",
      depth: Math.max(0, tree.length / TREE_MARK.length - 1),
    };
  });
}

/** `bg: bg3 bg4 +1`: the widget shows the count and the first ids; list_agents names up to eight. */
function taskCell(summary: BackgroundTaskSummary): string {
  const shown = summary.ids.slice(0, UI_LAYOUT.taskCellIds);
  const more = summary.count - shown.length;
  return `bg: ${shown.join(" ")}${more > 0 ? ` +${more}` : ""}`;
}

export type StatusDisplayRow = Pick<StatusRow, "label" | "terminalId" | "sessionId" | "depth"> & {
  text: string;
};

// Under width pressure the task goes first, then elapsed time, then usage, then context.
const STATUS_LAYOUTS = [
  { task: true, elapsed: true, usage: true, context: true },
  { task: false, elapsed: true, usage: true, context: true },
  { task: false, elapsed: false, usage: true, context: true },
  { task: false, elapsed: false, usage: false, context: true },
  { task: false, elapsed: false, usage: false, context: false },
] as const;

type StatusLayout = (typeof STATUS_LAYOUTS)[number];

function themed(theme: UiTheme | undefined, color: string, text: string): string {
  return theme?.fg?.(color, text) ?? text;
}

function statusColumns(rows: readonly StatusRow[]) {
  const definitionWidth = Math.max(0, ...rows.map((row) => visibleWidth(row.definition)));
  const identities = rows.map(
    (row) =>
      `${row.tree}${row.indicator} ${padVisible(row.definition, definitionWidth)}${COLUMN_GAP}${row.agentLabel}`,
  );
  const identityWidth = Math.max(0, ...identities.map(visibleWidth));
  const widths = {
    identity: identityWidth,
    state: Math.max(0, ...rows.map((row) => visibleWidth(row.ambientState))),
    elapsed: Math.max(0, ...rows.map((row) => visibleWidth(row.elapsed))),
    model: Math.max(0, ...rows.map((row) => visibleWidth(row.model))),
    thinking: Math.max(0, ...rows.map((row) => visibleWidth(row.thinking))),
    context: Math.max(0, ...rows.map((row) => visibleWidth(row.context))),
    usage: Math.max(0, ...rows.map((row) => visibleWidth(row.usage))),
    tasks: Math.max(0, ...rows.map((row) => visibleWidth(row.tasks))),
    inactivity: Math.max(0, ...rows.map((row) => visibleWidth(row.inactivity))),
  };
  return { definitionWidth, widths };
}

function layoutWidth(columns: ReturnType<typeof statusColumns>, layout: StatusLayout): number {
  const widths = columns.widths;
  const values = [
    widths.identity,
    ...(widths.state ? [widths.state] : []),
    ...(layout.elapsed && widths.elapsed ? [widths.elapsed] : []),
    ...(widths.model ? [widths.model] : []),
    ...(widths.thinking ? [widths.thinking] : []),
    ...(layout.usage && widths.usage ? [widths.usage] : []),
    ...(layout.context && widths.context ? [widths.context] : []),
    ...(layout.context && widths.tasks ? [widths.tasks] : []),
    ...(widths.inactivity ? [widths.inactivity] : []),
  ];
  return (
    values.reduce((total, width) => total + width, 0) +
    Math.max(0, values.length - 1) * COLUMN_GAP.length
  );
}

function renderIdentity(
  row: StatusRow,
  definitionWidth: number,
  identityWidth: number,
  theme: UiTheme | undefined,
): string {
  const definition = padVisible(row.definition, definitionWidth);
  const raw = `${row.tree}${row.indicator} ${definition}${COLUMN_GAP}${row.agentLabel}`;
  return (
    themed(theme, "muted", row.tree) +
    themed(theme, STATE_COLOR[row.state] ?? "muted", `${row.indicator} `) +
    (theme?.bold?.(definition) ?? definition) +
    themed(theme, "muted", `${COLUMN_GAP}${row.agentLabel}`) +
    " ".repeat(Math.max(0, identityWidth - visibleWidth(raw)))
  );
}

function renderStatusLine(
  row: StatusRow,
  columns: ReturnType<typeof statusColumns>,
  layout: StatusLayout,
  width: number,
  theme: UiTheme | undefined,
  minTaskCols: number,
): string {
  const { definitionWidth, widths } = columns;
  const cells = [
    renderIdentity(row, definitionWidth, widths.identity, theme),
    ...(widths.state
      ? [
          themed(
            theme,
            STATE_COLOR[row.state] ?? "muted",
            padVisible(row.ambientState, widths.state),
          ),
        ]
      : []),
    ...(layout.elapsed && widths.elapsed
      ? [themed(theme, "muted", padVisible(row.elapsed, widths.elapsed))]
      : []),
    ...(widths.model ? [themed(theme, "muted", padVisible(row.model, widths.model))] : []),
    ...(widths.thinking ? [themed(theme, "muted", padVisible(row.thinking, widths.thinking))] : []),
    ...(layout.usage && widths.usage
      ? [themed(theme, "muted", padVisible(row.usage, widths.usage))]
      : []),
    ...(layout.context && widths.context
      ? [themed(theme, "muted", padVisible(row.context, widths.context))]
      : []),
    ...(layout.context && widths.tasks
      ? [themed(theme, "warning", padVisible(row.tasks, widths.tasks))]
      : []),
    ...(widths.inactivity
      ? [themed(theme, "muted", padVisible(row.inactivity, widths.inactivity))]
      : []),
  ];
  const fixed = cells.join(COLUMN_GAP);
  const task = layout.task && row.task ? `${COLUMN_GAP}${row.task}` : "";
  const availableTask = Math.max(0, width - visibleWidth(fixed) - COLUMN_GAP.length);
  const taskText =
    task && availableTask >= minTaskCols
      ? themed(theme, "muted", truncateToWidth(row.task, availableTask, "…"))
      : "";
  return truncateToWidth(
    `${taskText ? fixed : fixed.trimEnd()}${taskText ? `${COLUMN_GAP}${taskText}` : ""}`,
    Math.max(0, width),
    "…",
  );
}

function layoutStatusRows(
  rows: readonly StatusRow[],
  width: number | undefined,
  options: { theme?: UiTheme; minTaskCols: number; columnsFrom?: readonly StatusRow[] },
): StatusDisplayRow[] {
  const columns = statusColumns(options.columnsFrom ?? rows);
  const available = width === undefined ? Number.MAX_SAFE_INTEGER : Math.max(0, width);
  const layout =
    STATUS_LAYOUTS.find((candidate) => {
      const fixed = layoutWidth(columns, candidate);
      return (
        fixed <= available &&
        (!candidate.task || available - fixed >= options.minTaskCols + COLUMN_GAP.length)
      );
    }) ?? STATUS_LAYOUTS.at(-1)!;
  return rows.map((row) => ({
    label: row.label,
    ...(row.terminalId ? { terminalId: row.terminalId } : {}),
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    depth: row.depth,
    text: renderStatusLine(row, columns, layout, available, options.theme, options.minTaskCols),
  }));
}

export function renderStatusRows(
  agents: readonly AgentViewRow[],
  options: RowLayoutSettings & {
    now?: number;
    frame?: number;
    glyph?: string;
    animate?: boolean;
    width?: number;
    theme?: UiTheme;
    /**
     * Height cut: draw only these labels (a kept row's ancestors are kept too). Their connectors
     * come from the cut tree, with the "… more" line after it counted as a last top-level row;
     * column widths still come from every row, so the layout matches herdsman's.
     */
    keep?: ReadonlySet<string>;
  },
): StatusDisplayRow[] {
  const all = buildStatusRows(agents, options);
  const layoutOptions = { theme: options.theme, minTaskCols: options.minTaskCols };
  const { keep } = options;
  if (keep === undefined) return layoutStatusRows(all, options.width, layoutOptions);
  const trees = new Map(
    buildStatusTree(
      agents.filter((agent) => keep.has(agent.label)),
      true,
    ).map(({ agent, tree }) => [agent.label, tree]),
  );
  const shown = all
    .filter((row) => keep.has(row.label))
    .map((row) => ({ ...row, tree: trees.get(row.label) ?? row.tree }));
  return layoutStatusRows(shown, options.width, { ...layoutOptions, columnsFrom: all });
}

export function formatAmbientStatusCounts(agents: readonly AgentViewRow[]): string {
  return ["●", "◐", "◌", "?", "×"]
    .map(
      (marker) =>
        [marker, agents.filter((agent) => lifecycleMarker(agent.state) === marker).length] as const,
    )
    .filter(([, count]) => count > 0)
    .map(([marker, count]) => `${marker} ${count}`)
    .join("  ");
}

function activityMarker(
  state: LifecyclePresentationState | LocalActivity,
  activeAgents: number,
): string {
  return (state === "idle" || state === "done") && activeAgents > 0 ? "◉" : lifecycleMarker(state);
}

export function headerActivity(local: LocalActivity, active: boolean) {
  const marker = activityMarker(local, active ? 1 : 0);
  return {
    marker,
    color: marker === "◉" ? "accent" : lifecycleColor(local),
  };
}

function safeLine(text: string, width: number): string {
  return truncateToWidth(text, Math.max(0, width), "…");
}

/**
 * Header first, then agent rows; over `maxRows` agents are cut and herdsman's "… more" line closes it.
 * Deeper rows go first: the rows kept are the shallowest that fit, in tree order, so a kept row's
 * ancestors are always kept too. Rows without a depth count as top-level.
 */
export function boundedWidgetRows<T extends { text: string; depth?: number }>(
  header: T[],
  agents: T[],
  maxRows: number,
  width: number,
): T[] {
  if (header.length + agents.length <= maxRows) return [...header, ...agents];
  if (maxRows === 1) return header.slice(0, 1);
  const capacity = maxRows - UI_LAYOUT.capFrameRows;
  const reserve = agents.length
    ? Math.min(
        agents.length,
        maxRows >= UI_LAYOUT.capKeepTwoFrom
          ? UI_LAYOUT.keptTwo
          : maxRows >= UI_LAYOUT.capKeepOneFrom
            ? 1
            : 0,
      )
    : 0;
  const headerCount = Math.min(header.length - 1, capacity - reserve);
  const agentCount = Math.min(agents.length, capacity - headerCount);
  const kept = shallowestFirst(agents, agentCount);
  return [
    header[0],
    ...header.slice(1, 1 + headerCount),
    ...kept,
    { text: safeLine("… more", width) } as T,
  ] as T[];
}

/** The `count` shallowest rows (ties broken by tree order), returned in tree order. */
function shallowestFirst<T extends { depth?: number }>(rows: readonly T[], count: number): T[] {
  const chosen = new Set(
    rows
      .map((row, index) => ({ depth: row.depth ?? 0, index }))
      .sort((a, b) => a.depth - b.depth || a.index - b.index)
      .slice(0, Math.max(0, count))
      .map(({ index }) => index),
  );
  return rows.filter((_, index) => chosen.has(index));
}

function tailTruncate(value: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(value) <= width) return value;
  const ellipsis = "…";
  if (visibleWidth(ellipsis) >= width) return truncateToWidth(ellipsis, width, "");
  const characters = Array.from(value);
  for (let start = 0; start < characters.length; start++) {
    const candidate = ellipsis + characters.slice(start).join("");
    if (visibleWidth(candidate) <= width) return candidate;
  }
  return truncateToWidth(value, width, "");
}

export function renderBreadcrumb(
  segments: BreadcrumbSegment[],
  width: number,
  marker = "?",
  theme?: UiTheme,
): string {
  if (width <= 0) return "";
  const visible = segments
    .map((segment) => ({ ...segment, text: sanitizeText(segment.text) }))
    .filter((segment) => segment.text);
  const current = visible.at(-1);
  if (current === undefined || width <= visibleWidth(marker))
    return truncateToWidth(marker, width, "");
  const prefix = `${marker}${themed(theme, "muted", " ")}`;
  const available = width - visibleWidth(prefix);
  if (available <= 0) return marker;
  const currentText = tailTruncate(current.text, available);
  const included: BreadcrumbSegment[] = [{ ...current, text: currentText }];
  for (let index = visible.length - UI_LAYOUT.penultimateFromEnd; index >= 0; index--) {
    const candidate = [visible[index]!, ...included];
    const candidateText = `${prefix}${candidate.map(({ text }) => text).join(" → ")}`;
    if (visibleWidth(candidateText) <= width) included.unshift(visible[index]!);
    else break;
  }
  return `${prefix}${included
    .map((segment, index) => {
      const role =
        index === included.length - 1 && segment.role && segment.text.startsWith(segment.role)
          ? segment.role
          : undefined;
      return role
        ? `${themed(theme, "text", theme?.bold?.(role) ?? role)}${themed(theme, "muted", segment.text.slice(role.length))}`
        : themed(theme, "muted", segment.text);
    })
    .join(" → ")}`;
}

export function renderToolMetadata(tools: readonly string[] | undefined, width: number): string {
  if (!tools?.length || width <= 0) return "";
  const tokens = [...tools];
  const full = `  [${tokens.join(", ")}]`;
  if (visibleWidth(full) <= width) return full;
  for (let count = tokens.length - 1; count > 0; count--) {
    const candidate = `  [${tokens.slice(0, count).join(", ")}, …]`;
    if (visibleWidth(candidate) <= width) return candidate;
  }
  return "";
}
