import assert from "node:assert/strict";
import test from "node:test";
import type { Component } from "@earendil-works/pi-tui";
import { FakeClock } from "@jszaday/pelegate/testing/fake-clock";
import type { AgentView, AgentViewSnapshot, LocalActivity } from "@jszaday/pelegate/ports/services";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import type { UiTheme } from "./herdsman-presentation.ts";
import {
  createChildStatusWidget,
  createOwnerStatusWidget,
  WIDGET_KEY,
  type WidgetHost,
} from "./status-widget.ts";

type Factory = (tui: { requestRender(): void }, theme: UiTheme) => Component;

class FakeHost implements WidgetHost {
  installs = 0;
  clears = 0;
  renders = 0;
  keys: string[] = [];
  component: Component | undefined;
  setWidget(key: string, content: Factory | undefined): void {
    this.keys.push(key);
    if (!content) {
      this.clears++;
      this.component = undefined;
      return;
    }
    this.installs++;
    this.component = content({ requestRender: () => this.renders++ }, plainTheme);
  }
  lines(width = 100): string[] {
    return [...(this.component?.render(width) ?? [])];
  }
}

const plainTheme: UiTheme = { fg: (_color, text) => text, bold: (text) => text };

class FakeView implements AgentView {
  listeners = new Set<() => void>();
  local: LocalActivity = "idle";
  snap: AgentViewSnapshot = { agents: [], stale: false, unavailable: false };
  reads = 0;
  snapshot() {
    this.reads++;
    return this.snap;
  }
  localActivity() {
    return this.local;
  }
  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(snap?: AgentViewSnapshot) {
    if (snap) this.snap = snap;
    for (const listener of this.listeners) listener();
  }
}

const withAgents = (
  count: number,
  state: AgentViewSnapshot["agents"][number]["state"] = "working",
): AgentViewSnapshot => ({
  agents: Array.from({ length: count }, (_, index) => ({
    label: `agent-${index}`,
    state,
    definition: "worker",
  })),
  stale: false,
  unavailable: false,
  breadcrumb: [{ text: "owner" }],
});

function setup(ui: Partial<typeof DEFAULTS.ui> = {}, make = createOwnerStatusWidget) {
  const host = new FakeHost();
  const view = new FakeView();
  const clock = new FakeClock(1_000_000);
  const settings = { ...DEFAULTS.ui, ...ui };
  const widget = make({ host, view, clock, settings: () => settings });
  return { host, view, clock, settings, widget };
}

test("start installs the widget under the key 'pelegate' and draws the current view", () => {
  const { host, view, widget } = setup();
  view.snap = withAgents(2);
  widget.start();
  assert.deepEqual(host.keys, [WIDGET_KEY]);
  assert.equal(WIDGET_KEY, "pelegate");
  assert.equal(host.lines().length, 3);
  assert.equal(host.renders, 1);
});

test("coalescing: changes inside the window draw once, at the end of the interval", () => {
  const { host, view, clock, settings, widget } = setup();
  widget.start();
  assert.equal(host.renders, 1);
  view.emit(withAgents(1));
  view.emit(withAgents(2));
  view.emit(withAgents(3));
  assert.equal(host.renders, 1, "no redraw inside the coalescing window");
  clock.advance(settings.redrawCoalesceMs - 1);
  assert.equal(host.renders, 1);
  clock.advance(1);
  assert.equal(host.renders, 2, "one trailing redraw");
  assert.equal(host.lines().length, 4, "the trailing redraw shows the last change");
});

test("coalescing negative control: a change after the window draws immediately", () => {
  const { host, view, clock, settings, widget } = setup();
  widget.start();
  clock.advance(settings.redrawCoalesceMs);
  view.emit(withAgents(1, "settling"));
  assert.equal(host.renders, 2);
  assert.equal(clock.pending, 0, "no timer left behind");
});

test("coalescing follows the setting: a shorter window redraws sooner", () => {
  const { host, view, clock, widget } = setup({ redrawCoalesceMs: 1000 });
  widget.start();
  view.emit(withAgents(1, "settling"));
  clock.advance(999);
  assert.equal(host.renders, 1);
  clock.advance(1);
  assert.equal(host.renders, 2);
});

test("an event after a quiet window renders at once with the default settings", () => {
  const { host, view, clock, widget } = setup();
  widget.start();
  clock.advance(DEFAULTS.ui.redrawCoalesceMs);
  view.emit(withAgents(1, "blocked"));
  assert.match(host.lines()[1]!, /blocked/u, "no wait after the event");
});

test("row cap: the widget shows at most statusWidgetMaxRows lines and ends in '… more'", () => {
  const { host, view, widget } = setup({ statusWidgetMaxRows: 4 });
  view.snap = withAgents(10);
  widget.start();
  const lines = host.lines();
  assert.equal(lines.length, 4);
  assert.match(lines.at(-1)!, /… more/u);
});

test("row cap negative control: a larger cap shows every agent", () => {
  const { host, view, widget } = setup({ statusWidgetMaxRows: 64 });
  view.snap = withAgents(10);
  widget.start();
  assert.equal(host.lines().length, 11);
});

test("row cap 0 keeps the widget out, and a later nonzero cap brings it in", () => {
  const { host, view, clock, settings, widget } = setup({ statusWidgetMaxRows: 0 });
  view.snap = withAgents(2);
  widget.start();
  assert.equal(host.installs, 0, "hidden: nothing installed");
  settings.statusWidgetMaxRows = 8;
  clock.advance(settings.redrawCoalesceMs);
  view.emit();
  assert.equal(host.installs, 1);
  assert.equal(host.lines().length, 3);
  settings.statusWidgetMaxRows = 0;
  clock.advance(settings.redrawCoalesceMs);
  view.emit();
  assert.equal(host.clears, 1, "setting the cap to 0 clears the widget");
});

test("dispose clears the widget, unsubscribes and cancels a pending redraw; twice is harmless", () => {
  const { host, view, clock, settings, widget } = setup();
  widget.start();
  view.emit(withAgents(1));
  assert.equal(clock.pending, 1);
  widget.dispose();
  assert.equal(host.clears, 1);
  assert.equal(view.listeners.size, 0);
  assert.equal(clock.pending, 0);
  widget.dispose();
  assert.equal(host.clears, 1, "second dispose does nothing");
  const rendersBefore = host.renders;
  view.emit(withAgents(2));
  widget.refresh();
  clock.advance(settings.redrawCoalesceMs * 2);
  assert.equal(host.renders, rendersBefore, "nothing draws after dispose");
  assert.equal(host.installs, 1, "nothing reinstalls after dispose");
});

test("dispose before start installs nothing and does not clear", () => {
  const { host, widget } = setup();
  widget.dispose();
  widget.start();
  assert.deepEqual(host.keys, []);
});

test("start twice subscribes once", () => {
  const { view, widget } = setup();
  widget.start();
  widget.start();
  assert.equal(view.listeners.size, 1);
});

test("the component renders the latest snapshot and this session's live activity", () => {
  const { host, view, widget } = setup();
  view.snap = withAgents(1);
  widget.start();
  assert.match(host.lines()[0]!, /^◉ owner/u);
  view.local = "working";
  assert.match(host.lines()[0]!, /^● owner/u, "activity is read at render time");
});

test("the child widget shows the identity line only; the owner widget shows rows", () => {
  const child = setup({}, createChildStatusWidget);
  child.view.snap = { ...withAgents(3), ownTools: ["read"] };
  child.widget.start();
  assert.equal(child.host.lines().length, 1);
  assert.match(child.host.lines()[0]!, /\[read\]/u);
  const owner = setup();
  owner.view.snap = { ...withAgents(3), ownTools: ["read"] };
  owner.widget.start();
  assert.equal(owner.host.lines().length, 4);
});

test("spinner: its own tick advances the frame every spinnerFrameMs without re-reading the view", () => {
  const { host, view, clock, settings, widget } = setup();
  view.snap = withAgents(1);
  widget.start();
  const first = host.lines()[1]!;
  const renders = host.renders;
  const reads = view.reads;
  clock.advance(settings.spinnerFrameMs - 1);
  assert.equal(host.lines()[1], first, "no frame before the interval");
  clock.advance(1);
  assert.equal(host.renders, renders + 1, "one redraw per frame");
  assert.notEqual(host.lines()[1], first, "the spinner moved");
  assert.equal(view.reads, reads, "the tick draws cached data");
  clock.advance(settings.spinnerFrameMs * 9);
  assert.equal(host.renders, renders + 10, "ten frames in ten intervals");
});

test("spinner negative control: a data redraw does not advance the frame", () => {
  const { host, view, clock, settings, widget } = setup({ spinnerFrameMs: 1000 });
  view.snap = withAgents(1);
  widget.start();
  const first = host.lines()[1]!;
  clock.advance(settings.redrawCoalesceMs);
  view.emit();
  assert.equal(host.renders, 2, "the data redraw happened");
  assert.equal(host.lines()[1], first, "with the same frame");
});

test("spinner: no timer while no row animates, and it stops when the last one does", () => {
  const { view, clock, settings, widget } = setup();
  view.snap = withAgents(2, "settling");
  widget.start();
  assert.equal(clock.pending, 0, "idle rows: no timer");
  clock.advance(settings.redrawCoalesceMs);
  view.emit(withAgents(1, "starting"));
  assert.equal(clock.pending, 1, "a starting row animates");
  clock.advance(settings.redrawCoalesceMs);
  view.emit(withAgents(1, "blocked"));
  assert.equal(clock.pending, 0, "stopped with the last animating row");
  view.emit({ ...withAgents(1), stale: true });
  clock.advance(settings.redrawCoalesceMs);
  assert.equal(clock.pending, 0, "a stale view does not animate");
  view.emit({ agents: [], stale: false, unavailable: false });
  clock.advance(settings.redrawCoalesceMs);
  assert.equal(clock.pending, 0, "no agents: no timer");
});

test("spinner: the child widget never animates; dispose stops the owner's", () => {
  const child = setup({}, createChildStatusWidget);
  child.view.snap = withAgents(2);
  child.widget.start();
  assert.equal(child.clock.pending, 0);
  const owner = setup();
  owner.view.snap = withAgents(2);
  owner.widget.start();
  assert.equal(owner.clock.pending, 1);
  owner.widget.dispose();
  assert.equal(owner.clock.pending, 0);
});

test("spinner: refresh restarts the tick at a changed spinnerFrameMs", () => {
  const { host, view, clock, settings, widget } = setup({ spinnerFrameMs: 1000 });
  view.snap = withAgents(1);
  widget.start();
  settings.spinnerFrameMs = 100;
  clock.advance(settings.redrawCoalesceMs);
  widget.refresh();
  const renders = host.renders;
  clock.advance(100);
  assert.equal(host.renders, renders + 1);
  assert.equal(clock.pending, 1, "one tick, not two");
});

test("refresh re-reads settings: cap 0 to 3 shows the widget at once with an idle view", () => {
  const { host, clock, settings, widget } = setup({ statusWidgetMaxRows: 0 });
  widget.start();
  assert.equal(host.installs, 0);
  settings.statusWidgetMaxRows = 3;
  widget.refresh();
  assert.equal(host.installs, 1, "no wait for the coalescing window or a view change");
  assert.equal(clock.pending, 0);
  settings.statusWidgetMaxRows = 0;
  widget.refresh();
  assert.equal(host.clears, 1);
});

test("refresh negative control: without it a raised cap stays unseen", () => {
  const { host, settings, widget } = setup({ statusWidgetMaxRows: 0 });
  widget.start();
  settings.statusWidgetMaxRows = 3;
  assert.equal(host.installs, 0);
});

test("refresh reschedules a pending redraw when the interval setting changed", () => {
  const { host, view, clock, settings, widget } = setup({ redrawCoalesceMs: 5000 });
  widget.start();
  view.emit(withAgents(1, "settling"));
  assert.equal(host.renders, 1);
  settings.redrawCoalesceMs = 200;
  widget.refresh();
  clock.advance(200);
  assert.equal(host.renders, 2);
  assert.equal(clock.pending, 0);
});

test("child widget: once its own tracker exists and has agents, their rows follow the identity line", () => {
  const host = new FakeHost();
  const view = new FakeView();
  view.snap = { agents: [], stale: false, unavailable: false, breadcrumb: [{ text: "relay" }] };
  const clock = new FakeClock(1_000_000);
  const settings = { ...DEFAULTS.ui };
  let subtree: FakeView | undefined;
  const widget = createChildStatusWidget({
    host,
    view,
    clock,
    settings: () => settings,
    subtree: () => subtree,
  });
  widget.start();
  assert.equal(host.lines().length, 1, "no tracker yet: the identity line alone");
  subtree = new FakeView();
  widget.refresh();
  assert.equal(host.lines().length, 1, "a tracker with no agents: still the identity line");
  clock.advance(settings.redrawCoalesceMs);
  subtree.emit({
    ...withAgents(2),
    usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0.5 },
  });
  clock.advance(settings.redrawCoalesceMs);
  const lines = host.lines();
  assert.equal(lines.length, 3, lines.join("\n"));
  assert.match(lines[0]!, /relay/);
  assert.match(lines[0]!, /\$0\.500/, "the header shows the subtree's total");
  assert.match(lines[1]!, /agent-0/);
  widget.dispose();
  assert.equal(subtree.listeners.size, 0, "dispose unsubscribes from the subtree");
});
