// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: a tree usage total in the header (dropped before the run time), the render path of herdsman's StatusWidget as a pure function of snapshot, settings, time and width, without focus, git, execution and mouse-hit handling.

import type { AgentViewSnapshot, LocalActivity } from "@jszaday/pelegate/ports/services";
import type { Settings } from "@jszaday/pelegate/settings/schema";
import {
  boundedWidgetRows,
  formatAmbientStatusCounts,
  formatElapsed,
  headerActivity,
  spinnerGlyph,
  renderBreadcrumb,
  renderStatusRows,
  renderToolMetadata,
  sanitizeSnapshot,
  type UiTheme,
} from "./herdsman-presentation.ts";
import { formatUsage } from "@jszaday/pelegate/presentation/usage";
import { truncateToWidth, visibleWidth } from "./text-width.ts";

export interface StatusRenderInput {
  snapshot: AgentViewSnapshot;
  local: LocalActivity;
  settings: Settings["ui"];
  /** `Clock.now()` for this redraw. */
  now: number;
  width: number;
  /** Spinner frame; advances once per redraw. */
  frame?: number;
  /** Drawn in place of the spinner glyph on every animating row; `createStatusRenderer` fills in the frame. */
  glyph?: string;
  theme?: UiTheme;
}

/**
 * The widget lines: a header (breadcrumb, tools, run time, counts, freshness) followed by one row
 * per agent, cut to `settings.statusWidgetMaxRows` lines with a "… more" line when rows are left
 * out. A cap of 0 gives no lines. An `identityOnly` snapshot gives the header alone.
 */
export function renderStatusWidget(input: StatusRenderInput): string[] {
  const { local, settings, theme } = input;
  const s = sanitizeSnapshot(input.snapshot);
  const maxRows = settings.statusWidgetMaxRows;
  if (maxRows <= 0) return [];
  const availableWidth = Math.max(0, input.width);
  const marker = headerActivity(
    local,
    !s.stale &&
      !s.unavailable &&
      s.agents.some((agent) => ["working", "starting", "settling"].includes(agent.state)),
  ).marker;
  const observedNow = s.stale ? s.refreshedAt : input.now;
  const elapsed =
    observedNow === undefined ? undefined : formatElapsed(s.runStartedAt, observedNow);
  let run = !s.identityOnly && elapsed ? ` · ${elapsed}` : "";
  // The tree total (everything below this session), formatted like pi's footer.
  const usageText = s.identityOnly ? "" : formatUsage(s.usage, settings.usageDisplay);
  let total = usageText ? ` · ${usageText}` : "";
  const counts = s.identityOnly || s.unavailable ? "" : formatAmbientStatusCounts(s.agents);
  const freshness = s.unavailable ? "unavailable" : s.stale ? "stale" : "";
  const freshnessSuffix = freshness ? `  ${freshness}` : "";
  const fullSuffix = s.unavailable
    ? freshnessSuffix
    : counts
      ? `  ${counts}${s.stale ? " · stale" : ""}`
      : freshnessSuffix;
  const fullSuffixWidth = visibleWidth(fullSuffix);
  const freshnessSuffixWidth = visibleWidth(freshnessSuffix);
  const breadcrumbSegments = s.breadcrumb ?? [{ text: "?" }];
  const fullIdentityWidth = visibleWidth(
    renderBreadcrumb(breadcrumbSegments, Number.MAX_SAFE_INTEGER, marker, theme),
  );
  const reservedSuffixWidth =
    freshness && fullSuffixWidth + fullIdentityWidth <= availableWidth
      ? fullSuffixWidth
      : freshnessSuffixWidth ||
        (fullSuffixWidth + fullIdentityWidth <= availableWidth ? fullSuffixWidth : 0);
  const breadcrumb = renderBreadcrumb(
    breadcrumbSegments,
    Math.max(0, availableWidth - reservedSuffixWidth),
    marker,
    theme,
  );
  const remainingWidth = Math.max(0, availableWidth - visibleWidth(breadcrumb));
  const includeCounts = !!counts && visibleWidth(fullSuffix) <= remainingWidth;
  const suffixBody = includeCounts ? `${counts}${s.stale ? " · stale" : ""}` : freshness;
  const suffixText = suffixBody ? `${breadcrumb ? "  " : ""}${suffixBody}` : "";
  const tools = renderToolMetadata(
    s.ownTools,
    Math.max(0, remainingWidth - visibleWidth(suffixText)),
  );
  // Under width pressure the usage total goes first, then the run time.
  const fits = () =>
    visibleWidth(breadcrumb) +
      visibleWidth(tools) +
      visibleWidth(run) +
      visibleWidth(total) +
      visibleWidth(suffixText) <=
    availableWidth;
  if (!fits()) total = "";
  if (!fits()) run = "";
  const markerColor = headerActivity(local, marker === "◉").color;
  const fg = (color: string, text: string) => theme?.fg(color, text) ?? text;
  const styledBreadcrumb = breadcrumb.startsWith(marker)
    ? `${fg(markerColor, marker)}${breadcrumb.slice(marker.length)}`
    : breadcrumb;
  const styledTools = tools ? fg("muted", tools) : "";
  const styledRun = run ? fg("accent", run) : "";
  const styledTotal = total ? fg("muted", total) : "";
  const styledSuffix = !suffixText
    ? ""
    : s.unavailable
      ? fg("warning", suffixText)
      : s.stale
        ? `${includeCounts ? fg("muted", `${breadcrumb ? "  " : ""}${counts} · `) : breadcrumb ? "  " : ""}${fg("warning", "stale")}`
        : fg("muted", suffixText);
  const builtHeader = `${styledBreadcrumb}${styledTools}${styledRun}${styledTotal}${styledSuffix}`;
  const compactStaleHeader =
    s.stale && !s.unavailable && !breadcrumb && visibleWidth(`${marker} stale`) <= availableWidth
      ? `${fg(markerColor, marker)} ${fg("warning", "stale")}`
      : builtHeader;
  const header = truncateToWidth(compactStaleHeader, availableWidth, "…");
  if (s.identityOnly) return [header];
  const rowOptions = {
    now: observedNow,
    frame: input.frame ?? 0,
    ...(input.glyph !== undefined ? { glyph: input.glyph } : {}),
    animate: !s.stale && !s.unavailable,
    width: availableWidth,
    theme,
    taskMaxChars: settings.taskMaxChars,
    minTaskCols: settings.minTaskCols,
    usageDisplay: settings.usageDisplay,
  };
  const rows = renderStatusRows(s.agents, rowOptions);
  const bounded = boundedWidgetRows<{ text: string; label?: string }>(
    [{ text: header }],
    rows,
    maxRows,
    input.width,
  );
  if (bounded.length - 1 >= rows.length) return bounded.map(({ text }) => text);
  // Rows were cut: draw the kept rows again from the cut tree, so connectors describe what is
  // shown (no `│` or `├─` leading to a row that is gone).
  if (bounded.length === 1) return [header];
  const kept = new Set(bounded.flatMap((row) => (row.label !== undefined ? [row.label] : [])));
  const redrawn = renderStatusRows(s.agents, { ...rowOptions, keep: kept });
  return [header, ...redrawn.map(({ text }) => text), bounded.at(-1)!.text];
}

// A private-use character no real text carries; it stands for the spinner glyph in a cached layout.
const GLYPH_SLOT = String.fromCodePoint(0xe000); // pelegate-protocol: private-use code point, a placeholder that never leaves this file

interface CachedLines {
  generation: number;
  snapshot: AgentViewSnapshot;
  key: string;
  theme: UiTheme | undefined;
  lines: string[];
}

/**
 * `renderStatusWidget` for a widget that redraws on a spinner tick. A tick changes the output in
 * two ways only, the spinner glyph (one cell wide in every frame, so no layout depends on it) and the
 * elapsed times, so the lines are laid out once per status snapshot, width, settings and set of
 * elapsed texts, with a slot where the glyph goes. A tick that changes neither fills the slot and
 * measures nothing. The output is byte-identical to `renderStatusWidget`'s for the same input.
 */
export function createStatusRenderer(): {
  render(input: StatusRenderInput): string[];
  /** Forget the cached layout; call when the status snapshot was re-read. */
  invalidate(): void;
  /** Drop the cached lines (the widget is going away). */
  dispose(): void;
} {
  let generation = 0;
  let cached: CachedLines | undefined;
  const elapsedKey = (snapshot: AgentViewSnapshot, now: number): string => {
    const at = snapshot.stale ? snapshot.refreshedAt : now;
    if (at === undefined) return "";
    return [snapshot.runStartedAt, ...snapshot.agents.map((agent) => agent.startedAt)]
      .map((startedAt) => formatElapsed(startedAt, at) ?? "")
      .join("\x00");
  };
  const fill = (lines: string[], frame: number) => {
    const glyph = spinnerGlyph(frame);
    return lines.map((line) =>
      line.includes(GLYPH_SLOT) ? line.replaceAll(GLYPH_SLOT, glyph) : line,
    );
  };
  return {
    invalidate() {
      generation++;
    },
    dispose() {
      generation++;
      cached = undefined;
    },
    render(input) {
      const { settings, snapshot } = input;
      if (settings.statusWidgetMaxRows <= 0) return [];
      const key = [
        input.local,
        input.width,
        settings.statusWidgetMaxRows,
        settings.taskMaxChars,
        settings.minTaskCols,
        settings.usageDisplay,
        elapsedKey(snapshot, input.now),
      ].join("\x01");
      if (
        cached?.generation === generation &&
        cached.snapshot === snapshot &&
        cached.key === key &&
        cached.theme === input.theme
      )
        return fill(cached.lines, input.frame ?? 0);
      // Text containing the slot character would be rewritten with the glyph: draw it uncached.
      if (JSON.stringify(snapshot).includes(GLYPH_SLOT)) {
        cached = undefined;
        return renderStatusWidget(input);
      }
      const lines = renderStatusWidget({ ...input, glyph: GLYPH_SLOT });
      cached = { generation, snapshot, key, theme: input.theme, lines };
      return fill(lines, input.frame ?? 0);
    },
  };
}
