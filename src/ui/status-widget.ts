// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: widget lifecycle rebuilt around the AgentView port, a Clock and throttled redraws; supervisor, focus, git and polling code removed.

import type { Component } from "@earendil-works/pi-tui";
import type { Clock, TimerHandle } from "../ports/runtime.ts";
import type { AgentView } from "../ports/services.ts";
import type { Settings } from "../settings/schema.ts";
import type { UiTheme } from "./herdsman-presentation.ts";
import { renderStatusWidget } from "./status-render.ts";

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
}

export interface StatusWidgetController {
  /** Subscribes to the view and draws once. Does nothing after `dispose`. */
  start(): void;
  /**
   * Redraws now if the throttle allows, otherwise at its end. Re-reads settings every call: the
   * root calls it when settings change, which shows a widget hidden by a cap of 0, hides it when
   * the cap becomes 0, and reschedules a pending redraw for a changed
   * `ui.presentationMinIntervalMs`. Does nothing after `dispose`.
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
  let frame = 0;
  let requestRender: (() => void) | undefined;
  // The child widget shows only its own identity line (herdsman sets identityOnly always).
  const read = () => {
    const current = view.snapshot();
    return variant === "child" ? { ...current, identityOnly: true } : current;
  };
  let snapshot = read();

  const install = () => {
    host.setWidget(WIDGET_KEY, (tui, theme) => {
      requestRender = () => tui.requestRender();
      return {
        render: (width: number) =>
          disposed
            ? []
            : renderStatusWidget({
                snapshot,
                local: view.localActivity(),
                settings: deps.settings(),
                now: clock.now(),
                width,
                frame,
                theme,
              }),
        invalidate: () => {},
        dispose: () => {
          requestRender = undefined;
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

  const draw = () => {
    timer = undefined;
    if (disposed) return;
    lastDrawAt = clock.now();
    snapshot = read();
    frame++;
    if (deps.settings().statusWidgetMaxRows <= 0) {
      uninstall();
      return;
    }
    if (!installed) install();
    requestRender?.();
  };

  const refresh = () => {
    if (disposed) return;
    // A pending trailing redraw is rescheduled, so a changed interval takes effect now.
    timer?.cancel();
    timer = undefined;
    const shouldShow = deps.settings().statusWidgetMaxRows > 0;
    // Showing or hiding the widget is not throttled.
    if (shouldShow !== installed) return draw();
    const wait =
      lastDrawAt === undefined
        ? 0
        : Math.max(0, deps.settings().presentationMinIntervalMs - (clock.now() - lastDrawAt));
    if (wait <= 0) draw();
    else timer = clock.setTimeout(draw, wait);
  };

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
      unsubscribe?.();
      unsubscribe = undefined;
      uninstall();
    },
  };
}

/** The owner-side agent widget: header with this session's activity, then one row per agent. */
export const createOwnerStatusWidget = (deps: StatusWidgetDeps): StatusWidgetController =>
  createController("owner", deps);

/** The child-side widget: the identity line (ancestry breadcrumb, own tools) under the same key. */
export const createChildStatusWidget = (deps: StatusWidgetDeps): StatusWidgetController =>
  createController("child", deps);
