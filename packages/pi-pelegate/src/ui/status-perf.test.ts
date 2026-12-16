import assert from "node:assert/strict";
import test from "node:test";
import type { Component } from "@earendil-works/pi-tui";
import type { AgentView, AgentViewSnapshot } from "@jszaday/pelegate/ports/services";
import { FakeClock } from "@jszaday/pelegate/testing/fake-clock";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import { spinnerGlyph, type UiTheme } from "./herdsman-presentation.ts";
import { createStatusRenderer, renderStatusWidget } from "./status-render.ts";
import { createOwnerStatusWidget, type WidgetHost } from "./status-widget.ts";
import { graphemeWidth, visibleWidth } from "./text-width.ts";

const cp = String.fromCodePoint;
const ACUTE = cp(0x301);
const ZWJ = cp(0x200d);
const VS16 = cp(0xfe0f);
const SOFT_HYPHEN = cp(0xad);
const SLOT_CHAR = cp(0xe000);
const ESC = "\x1b";
const BEL = "\x07";

/**
 * Runs `body` and returns how many times the grapheme segmenter ran meanwhile. `body` may read the
 * running count, so one patch serves many probes.
 */
function segmenterCalls(body: (count: () => number) => void): number {
  const proto = Intl.Segmenter.prototype;
  const original = proto.segment;
  let calls = 0;
  proto.segment = function (this: Intl.Segmenter, text: string) {
    calls++;
    return original.call(this, text);
  };
  try {
    body(() => calls);
  } finally {
    proto.segment = original;
  }
  return calls;
}

const agentsOf = (count: number, state = "working"): AgentViewSnapshot["agents"] =>
  Array.from({ length: count }, (_, index) => ({
    label: `agent-${index}`,
    state,
    definition: "worker",
    task: `a fairly long task description for agent ${index}`,
    startedAt: 1_000_000 + index * 700,
  })) as AgentViewSnapshot["agents"];

const snapshotOf = (count: number, extra: Partial<AgentViewSnapshot> = {}): AgentViewSnapshot => ({
  agents: agentsOf(count),
  stale: false,
  unavailable: false,
  breadcrumb: [{ text: "owner" }],
  ...extra,
});

const base = {
  local: "idle" as const,
  settings: { ...DEFAULTS.ui, statusWidgetMaxRows: 200 },
  now: 1_060_000,
  width: 120,
};

test("visibleWidth fast path: every code unit and neighbour pairing agrees with the grapheme path", () => {
  // One pass finds the code units that take the fast path (no segmenter call), with the segmenter
  // patched once. A code unit off the fast path is measured by graphemeWidth itself, so comparing
  // the two there would test nothing: the comparisons run on the fast set, where they can fail.
  const fast = new Set<string>();
  segmenterCalls((count) => {
    for (let code = 0; code <= 0xffff; code++) {
      const char = String.fromCharCode(code);
      const before = count();
      visibleWidth(char);
      if (count() === before) fast.add(char);
    }
  });
  for (const char of fast) {
    const code = char.charCodeAt(0).toString(16);
    assert.equal(visibleWidth(char), graphemeWidth(char), code);
    for (const text of [`a${char}b`, char + char, char + ACUTE])
      assert.equal(visibleWidth(text), graphemeWidth(text), `${code} in ${JSON.stringify(text)}`);
  }
  // The fast path covers printable ASCII and the spinner, and nothing that needs the segmenter.
  for (const char of ["a", " ", "⠋", "├", "…", "●"]) assert.ok(fast.has(char), char);
  for (const char of ["日", ACUTE, ESC, ZWJ, "◽", VS16, SOFT_HYPHEN, "\t", SLOT_CHAR])
    assert.ok(!fast.has(char), JSON.stringify(char));
});

test("visibleWidth agrees with the grapheme path on mixed, CJK, emoji, combining and escape input", () => {
  for (const text of [
    "plain ascii 0123",
    "mixed 日本語 and abc",
    "● ◐ ◌ ? × ◉ ○ · → … ├─ └─ │",
    "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏",
    `e${ACUTE} combining`,
    `😀 emoji 👨${ZWJ}👩${ZWJ}👧 and ◽ and ❤${VS16}`,
    `${ESC}[31mred${ESC}[0m text`,
    `${ESC}]8;;http://x${BEL}link${ESC}]8;;${BEL}`,
    "tab\there",
    "",
  ])
    assert.equal(visibleWidth(text), graphemeWidth(text), JSON.stringify(text));
  // Negative control: wide text is not its length.
  assert.equal(visibleWidth("日本"), 4);
  assert.equal(visibleWidth("abc"), 3);
});

test("visibleWidth property: random printable ASCII never reaches the segmenter and measures its length", () => {
  let seed = 12345;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
  for (let round = 0; round < 500; round++) {
    const text = Array.from({ length: next() % 60 }, () =>
      String.fromCharCode(0x20 + (next() % 95)),
    ).join("");
    let width = -1;
    assert.equal(
      segmenterCalls(() => (width = visibleWidth(text))),
      0,
    );
    assert.equal(width, text.length);
    assert.equal(width, graphemeWidth(text));
  }
});

test("every spinner glyph is one cell, so a layout does not depend on the frame", () => {
  for (let frame = 0; frame < 20; frame++) assert.equal(graphemeWidth(spinnerGlyph(frame)), 1);
});

for (const count of [8, 64]) {
  test(`a full render of ${count} agents never runs the grapheme segmenter`, () => {
    const snapshot = snapshotOf(count);
    assert.equal(
      segmenterCalls(() => renderStatusWidget({ ...base, snapshot, frame: 3 })),
      0,
    );
  });
}

test("cached renderer output is byte-identical to a fresh render across frames, widths and seconds", () => {
  const snapshots: AgentViewSnapshot[] = [
    snapshotOf(12),
    snapshotOf(12, { stale: true, refreshedAt: 1_040_000 }),
    snapshotOf(5, { unavailable: true }),
    snapshotOf(3, {
      agents: [
        ...agentsOf(2),
        ...agentsOf(2, "idle").map((a) => ({ ...a, label: `i-${a.label}` })),
      ],
    }),
    snapshotOf(2, {
      agents: agentsOf(2).map((agent, index) => ({
        ...agent,
        task: index ? "日本語ワーカー wide" : `e${ACUTE} ${ESC}[31mred`,
      })),
    }),
  ];
  const theme: UiTheme = {
    fg: (color, text) => `<${color}>${text}</>`,
    bold: (text) => `*${text}*`,
  };
  for (const snapshot of snapshots) {
    const renderer = createStatusRenderer();
    for (const width of [10, 40, 80, 120, 200])
      for (let frame = 0; frame < 25; frame++) {
        const input = { ...base, snapshot, width, frame, now: base.now + frame * 120 };
        assert.deepEqual(
          renderer.render({ ...input, theme }),
          renderStatusWidget({ ...input, theme }),
        );
      }
  }
});

test("cached renderer: text that holds the slot character is drawn uncached and unchanged", () => {
  const snapshot = snapshotOf(2, {
    agents: agentsOf(2).map((agent) => ({ ...agent, task: `private ${SLOT_CHAR} use` })),
  });
  const renderer = createStatusRenderer();
  for (let frame = 0; frame < 3; frame++) {
    const lines = renderer.render({ ...base, snapshot, frame });
    assert.deepEqual(lines, renderStatusWidget({ ...base, snapshot, frame }));
    assert.ok(lines.some((line) => line.includes(SLOT_CHAR)));
  }
});

class Harness {
  readonly clock = new FakeClock(1_000_000);
  fgCalls = 0;
  component: Component | undefined;
  listeners = new Set<() => void>();
  snap: AgentViewSnapshot;
  readonly widget;
  constructor(count: number) {
    this.snap = snapshotOf(count);
    const theme: UiTheme = {
      fg: (_color, text) => {
        this.fgCalls++;
        return text;
      },
      bold: (text) => text,
    };
    const host: WidgetHost = {
      setWidget: (_key, content) => {
        this.component = content?.({ requestRender: () => {} }, theme);
      },
    };
    const view = {
      snapshot: () => this.snap,
      localActivity: () => "idle",
      onChange: (listener: () => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
    } as AgentView;
    this.widget = createOwnerStatusWidget({
      host,
      view,
      clock: this.clock,
      settings: () => ({ ...DEFAULTS.ui, statusWidgetMaxRows: 200 }),
    });
  }
  /** Theme calls (one per styled cell, so a proxy for layout passes) made by one render. */
  draw(): { lines: string[]; fg: number } {
    const before = this.fgCalls;
    const lines = [...this.component!.render(120)];
    return { lines, fg: this.fgCalls - before };
  }
}

for (const count of [8, 64]) {
  test(`spinner frames of ${count} agents lay out nothing; a new second or snapshot lays out once`, () => {
    const h = new Harness(count);
    h.widget.start();
    const first = h.draw();
    assert.ok(first.fg >= count, "the first render lays out every agent");
    // Frames inside one second change only the glyph.
    const frames = new Set<string>();
    for (let tick = 0; tick < 5; tick++) {
      h.clock.advance(DEFAULTS.ui.spinnerFrameMs);
      const frame = h.draw();
      assert.equal(frame.fg, 0, `frame ${tick} must not lay out`);
      frames.add(frame.lines[1]!);
    }
    assert.equal(frames.size, 5, "the glyph still advances every frame");
    // Negative controls: a changed elapsed text and a new snapshot do lay out.
    h.clock.advance(1_000);
    assert.ok(h.draw().fg >= count, "a new second re-lays out");
    h.snap = snapshotOf(count, { breadcrumb: [{ text: "other" }] });
    for (const listener of h.listeners) listener();
    h.clock.advance(DEFAULTS.ui.redrawCoalesceMs);
    assert.ok(h.draw().fg >= count, "a new snapshot re-lays out");
    h.widget.dispose();
  });
}

test("a theme switch behind a theme object of the same identity shows after the component's invalidate", () => {
  const clock = new FakeClock(1_000_000);
  let color = "muted";
  const theme: UiTheme = { fg: (_name, text) => `<${color}>${text}</>`, bold: (text) => text };
  let component: Component | undefined;
  const host: WidgetHost = {
    setWidget: (_key, content) => {
      component = content?.({ requestRender: () => {} }, theme);
    },
  };
  const snap = snapshotOf(2);
  const view = {
    snapshot: () => snap,
    localActivity: () => "idle",
    onChange: () => () => {},
  } as unknown as AgentView;
  const widget = createOwnerStatusWidget({
    host,
    view,
    clock,
    settings: () => ({ ...DEFAULTS.ui, statusWidgetMaxRows: 200 }),
  });
  widget.start();
  const before = component!.render(120).join("\n");
  assert.ok(before.includes("<muted>"));
  color = "dark";
  // Negative control: without invalidate the cache is still valid and shows the old theme.
  assert.equal(component!.render(120).join("\n"), before);
  component!.invalidate();
  const after = component!.render(120).join("\n");
  assert.ok(after.includes("<dark>") && !after.includes("<muted>"));
  widget.dispose();
});
