// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: widget lifecycle rebuilt around the AgentView port, a Clock, coalesced redraws and a spinner tick separate from data refreshes; supervisor, focus, git and polling code removed; a delegating child's widget also shows its own subtree.

import type { Component } from "@earendil-works/pi-tui";
import type { Clock, TimerHandle } from "@jszaday/pelegate/ports/runtime";
import type { AgentView, AgentViewSnapshot } from "@jszaday/pelegate/ports/services";
import type { Settings } from "@jszaday/pelegate/settings/schema";
import { animates, type UiTheme } from "./herdsman-presentation.ts";
import { createStatusRenderer } from "./status-render.ts";

/** The key under which the widgets register with pi (herdsman: "pi-herdsman"). */
export const WIDGET_KEY = "pelegate";

/** The slice of pi's `ctx.ui` the widgets use; `ExtensionUIContext` satisfies it. */
export interface WidgetHost {
  setWidget(
    key: string,
    content:
      | ((tui: { requestRender(): void }, theme: UiTheme) => Component & { dispose?(): void })
      | undefined,
  ): void;
}

export interface StatusWidgetDeps {
  host: WidgetHost;
  view: AgentView;
  clock: Clock;
  /** Read at every redraw, so a settings reload applies without rebuilding the widget. */
  settings: () => Settings["ui"];
  /**
   * Child widget only: the agents this child started (its own status tracker), once it may
   * delegate. Read at every refresh, since the tracker is built after the widget. While it is
   * absent or shows no agent, the child widget is the identity line alone.
   */
  subtree?: () => AgentView | undefined;
}

export interface StatusWidgetController {
  /** Subscribes to the view and draws once. Does nothing after `dispose`. */
  start(): void;
  /**
   * Re-reads the view and redraws: at once when nothing was drawn within `ui.redrawCoalesceMs`,
   * otherwise once at the end of that window, together with any further change. Re-reads settings
   * every call: the root calls it when settings change, which shows a widget hidden by a cap of 0,
   * hides it when the cap becomes 0, reschedules a pending redraw for a changed window and restarts
   * the spinner for a changed `ui.spinnerFrameMs`. Does nothing after `dispose`.
   */
  refresh(): void;
  /** Clears the widget and unsubscribes. Idempotent. */
  dispose(): void;
}

type Variant = "owner" | "child";

function createController(variant: Variant, deps: StatusWidgetDeps): StatusWidgetController {
  const { host, view, clock } = deps;
  let disposed = false;
  let installed = false;
  let unsubscribe: (() => void) | undefined;
  let timer: TimerHandle | undefined;
  let lastDrawAt: number | undefined;
  // The spinner frame advances only on the animation tick, never on a data redraw.
  let frame = 0;
  let animation: { handle: TimerHandle; everyMs: number } | undefined;
  let requestRender: (() => void) | undefined;
  let subtree: { view: AgentView; unsubscribe: () => void } | undefined;
  // The child widget shows its identity line (herdsman sets identityOnly always), plus the rows of
  // its own subtree when it has delegated: the same tree the owner widget draws.
  const read = (): AgentViewSnapshot => {
    const current = view.snapshot();
    if (variant === "owner") return current;
    const rows = subtree?.view.snapshot();
    if (rows === undefined || rows.agents.length === 0) return { ...current, identityOnly: true };
    return {
      ...current,
      identityOnly: false,
      agents: rows.agents,
      stale: current.stale || rows.stale,
      unavailable: current.unavailable || rows.unavailable,
      ...(rows.usage !== undefined ? { usage: rows.usage } : {}),
    };
  };
  /** Follows the subtree view once it exists (child widget only). */
  const syncSubtree = () => {
    const next = variant === "child" ? deps.subtree?.() : undefined;
    if (next === subtree?.view) return;
    subtree?.unsubscribe();
    subtree = next === undefined ? undefined : { view: next, unsubscribe: next.onChange(refresh) };
  };
  let snapshot = read();
  const renderer = createStatusRenderer();

  const install = () => {
    host.setWidget(WIDGET_KEY, (tui, theme) => {
      requestRender = () => tui.requestRender();
      return {
        render: (width: number) =>
          disposed
            ? []
            : renderer.render({
                snapshot,
                local: view.localActivity(),
                settings: deps.settings(),
                now: clock.now(),
                width,
                frame,
                theme,
              }),
        // pi calls this when the theme changes, and the theme object it handed us keeps its identity.
        invalidate: () => renderer.invalidate(),
        dispose: () => {
          requestRender = undefined;
          renderer.dispose();
        },
      };
    });
    installed = true;
  };

  const uninstall = () => {
    if (!installed) return;
    installed = false;
    requestRender = undefined;
    host.setWidget(WIDGET_KEY, undefined);
  };

  // A row spins only while working or starting, and not over a stale or unavailable view
  // (status-render's `animate`); an identity-only header has no rows.
  const animating = () =>
    installed &&
    !snapshot.identityOnly &&
    !snapshot.stale &&
    !snapshot.unavailable &&
    snapshot.agents.some((agent) => animates(agent.state));

  /** The tick redraws from the cached snapshot: only the spinner and elapsed times change. */
  const tick = () => {
    if (disposed) return;
    frame++;
    requestRender?.();
  };

  const stopAnimation = () => {
    animation?.handle.cancel();
    animation = undefined;
  };

  /** Runs the spinner tick exactly while a row animates, at the current `ui.spinnerFrameMs`. */
  const syncAnimation = () => {
    const everyMs = deps.settings().spinnerFrameMs;
    if (disposed || !animating()) return stopAnimation();
    if (animation?.everyMs === everyMs) return;
    stopAnimation();
    animation = { handle: clock.setInterval(tick, everyMs), everyMs };
  };

  const draw = () => {
    timer = undefined;
    if (disposed) return;
    lastDrawAt = clock.now();
    snapshot = read();
    renderer.invalidate();
    if (deps.settings().statusWidgetMaxRows <= 0) {
      uninstall();
      stopAnimation();
      return;
    }
    if (!installed) install();
    syncAnimation();
    requestRender?.();
  };

  function refresh(): void {
    if (disposed) return;
    syncSubtree();
    // A pending trailing redraw is rescheduled, so a changed interval takes effect now.
    timer?.cancel();
    timer = undefined;
    const shouldShow = deps.settings().statusWidgetMaxRows > 0;
    // Showing or hiding the widget is not coalesced.
    if (shouldShow !== installed) return draw();
    const wait =
      lastDrawAt === undefined
        ? 0
        : Math.max(0, deps.settings().redrawCoalesceMs - (clock.now() - lastDrawAt));
    if (wait <= 0) draw();
    else timer = clock.setTimeout(draw, wait);
  }

  return {
    start() {
      if (disposed || unsubscribe) return;
      unsubscribe = view.onChange(refresh);
      refresh();
    },
    refresh,
    dispose() {
      if (disposed) return;
      disposed = true;
      timer?.cancel();
      timer = undefined;
      stopAnimation();
      renderer.dispose();
      unsubscribe?.();
      unsubscribe = undefined;
      subtree?.unsubscribe();
      subtree = undefined;
      uninstall();
    },
  };
}

/** The owner-side agent widget: header with this session's activity, then one row per agent. */
export const createOwnerStatusWidget = (deps: StatusWidgetDeps): StatusWidgetController =>
  createController("owner", deps);

/**
 * The child-side widget: the identity line (ancestry breadcrumb, own tools) under the same key,
 * followed by the rows of `subtree` once this child has agents of its own.
 */
export const createChildStatusWidget = (deps: StatusWidgetDeps): StatusWidgetController =>
  createController("child", deps);
