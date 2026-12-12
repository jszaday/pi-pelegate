/* oxlint-disable no-control-regex -- the sanitizer tests match control characters on purpose */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { visibleWidth as piVisibleWidth } from "@earendil-works/pi-tui";
import type { AgentViewRow, AgentViewSnapshot } from "@jszaday/pelegate/ports/services";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import { sanitizeText } from "./herdsman-presentation.ts";
import { renderStatusWidget } from "./status-render.ts";
import { truncateToWidth, visibleWidth } from "./text-width.ts";

// The theme of scripts/capture-herdsman-widget.ts: ANSI codes that name the colour.
const COLOR_CODES: Record<string, number> = {
  success: 32,
  warning: 33,
  accent: 36,
  error: 31,
  muted: 90,
  text: 37,
};
const theme = {
  fg: (color: string, text: string) => `\u001b[${COLOR_CODES[color] ?? 39}m${text}\u001b[39m`,
  bold: (text: string) => `\u001b[1m${text}\u001b[22m`,
};

interface Case {
  name: string;
  width: number;
  now: number;
  local: "working" | "blocked" | "idle" | "unknown";
  settings: typeof DEFAULTS.ui;
  snapshot: AgentViewSnapshot;
  expected: string[];
}

const FIXTURE = fileURLToPath(
  new URL("../../test/fixtures/herdsman-widget/cases.json", import.meta.url),
);
const cases = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: Case[] }).cases;
const caseNamed = (name: string): Case => {
  const found = cases.find((entry) => entry.name === name);
  assert.ok(
    found,
    `fixture case "${name}" is missing; regenerate with scripts/capture-herdsman-widget.ts`,
  );
  return found;
};
const draw = (entry: Case, patch: Partial<Parameters<typeof renderStatusWidget>[0]> = {}) =>
  renderStatusWidget({
    snapshot: entry.snapshot,
    local: entry.local,
    settings: { ...DEFAULTS.ui, ...entry.settings },
    now: entry.now,
    width: entry.width,
    theme,
    ...patch,
  });

test("fixture covers every state and layout the brief names", () => {
  const names = cases.map((entry) => entry.name).join("|");
  for (const wanted of [
    "working",
    "blocked",
    "settling",
    "starting",
    "lost",
    "unknown",
    "stale snapshot",
    "interrupt recovery overdue",
    "many agents beyond the row cap",
    "child breadcrumb with tools",
  ])
    assert.match(names, new RegExp(wanted), `no fixture case for "${wanted}"`);
});

for (const entry of cases) {
  test(`matches pi-herdsman's widget output: ${entry.name}`, () => {
    assert.deepEqual(draw(entry), entry.expected);
  });
}

test("negative control: a changed agent state no longer matches herdsman's output", () => {
  const entry = caseNamed("working");
  const changed = structuredClone(entry.snapshot);
  changed.agents[0]!.state = "lost";
  assert.notDeepEqual(draw(entry, { snapshot: changed }), entry.expected);
});

test("negative control: another width no longer matches herdsman's output", () => {
  const entry = caseNamed("narrow width");
  assert.notDeepEqual(draw(entry, { width: entry.width + 30 }), entry.expected);
});

test("row cap: more agents than rows end in one '… more' line within the cap", () => {
  const entry = caseNamed("many agents beyond the row cap");
  const lines = draw(entry);
  assert.equal(lines.length, entry.settings.statusWidgetMaxRows);
  assert.match(lines.at(-1)!, /… more/u);
  assert.ok(lines.length < entry.snapshot.agents.length + 1);
});

test("row cap negative control: a cap above the row count shows every agent and no '… more'", () => {
  const entry = caseNamed("many agents beyond the row cap");
  const lines = draw(entry, {
    settings: { ...DEFAULTS.ui, statusWidgetMaxRows: entry.snapshot.agents.length + 1 },
  });
  assert.equal(lines.length, entry.snapshot.agents.length + 1);
  assert.ok(lines.every((line) => !line.includes("… more")));
});

test("row cap of 0 hides the widget; 1 keeps the header only", () => {
  const entry = caseNamed("many agents beyond the row cap");
  assert.deepEqual(draw(entry, { settings: { ...DEFAULTS.ui, statusWidgetMaxRows: 0 } }), []);
  assert.equal(draw(entry, { settings: { ...DEFAULTS.ui, statusWidgetMaxRows: 1 } }).length, 1);
});

const longTask = (task: string): AgentViewRow => ({
  label: "alpha",
  state: "working",
  definition: "worker",
  task,
});
const taskSnapshot = (task: string): AgentViewSnapshot => ({
  agents: [longTask(task)],
  stale: false,
  unavailable: false,
});

test("taskMaxChars cuts task text with an ellipsis; a larger limit keeps it", () => {
  const task = "a very long task description that keeps going and going";
  const base = { local: "idle", now: 0, width: 200, theme: undefined } as const;
  const cut = renderStatusWidget({
    ...base,
    snapshot: taskSnapshot(task),
    settings: { ...DEFAULTS.ui, taskMaxChars: 20 },
  });
  assert.match(cut[1]!, /a very long task de…$/u);
  const kept = renderStatusWidget({
    ...base,
    snapshot: taskSnapshot(task),
    settings: { ...DEFAULTS.ui, taskMaxChars: 80 },
  });
  assert.match(kept[1]!, /going and going$/u);
});

test("minTaskCols drops the task text when too little room is left; a smaller minimum keeps it", () => {
  const snapshot = taskSnapshot("some task text");
  const input = { snapshot, local: "idle", now: 0, width: 33, theme: undefined } as const;
  const dropped = renderStatusWidget({
    ...input,
    settings: { ...DEFAULTS.ui, minTaskCols: DEFAULTS.ui.minTaskCols },
  });
  assert.ok(!dropped[1]!.includes("some task"));
  const kept = renderStatusWidget({ ...input, settings: { ...DEFAULTS.ui, minTaskCols: 4 } });
  assert.match(kept[1]!, /some task/u);
});

test("identityOnly gives the header alone even with agents present", () => {
  const entry = caseNamed("child breadcrumb with tools");
  const snapshot = { ...entry.snapshot, agents: [longTask("x")] };
  assert.equal(draw(entry, { snapshot }).length, 1);
  assert.equal(draw(entry, { snapshot: { ...snapshot, identityOnly: false } }).length, 2);
});

test("width helpers agree with pi-tui on the characters the widgets show", () => {
  for (const text of [
    "plain",
    "● ◐ ◌ ? × ◉ ○ · → …",
    "⠋⠙⠹ spinner",
    "日本語ワーカー",
    "\u001b[31mred\u001b[0m text",
    "\u001b]8;;http://x\u0007link\u001b]8;;\u0007",
    "é combining",
    "😀 emoji",
    "",
  ])
    assert.equal(visibleWidth(text), piVisibleWidth(text), JSON.stringify(text));
});

test("width helper negative control: it is not a plain length count", () => {
  assert.notEqual(visibleWidth("日本語"), "日本語".length);
  assert.notEqual(visibleWidth("\u001b[31mx\u001b[0m"), "\u001b[31mx\u001b[0m".length);
});

test("truncateToWidth cuts on cluster boundaries, keeps leading styling and adds the ellipsis", () => {
  const reset = "\u001b[0m";
  assert.equal(truncateToWidth("abcdef", 4, "…"), `abc${reset}…${reset}`);
  assert.equal(truncateToWidth("abc", 4, "…"), "abc");
  assert.equal(truncateToWidth("日本語", 4, "…"), `日${reset}…${reset}`);
  assert.equal(
    truncateToWidth("\u001b[31mabcdef\u001b[39m", 4, "…"),
    `\u001b[31mabc${reset}…${reset}`,
  );
  assert.equal(truncateToWidth("abc", 0, "…"), "");
  for (const maxWidth of [1, 2, 3, 5, 8])
    assert.ok(visibleWidth(truncateToWidth("日本語ワーカーabc", maxWidth, "…")) <= maxWidth);
});

test("sanitizer: escape sequences, newlines and C1 controls in any AgentView string never reach the output", () => {
  const evil = "\u001b[31mred\u001b]0;title\u0007\nnext\u009b31mc1\u0085end";
  const snapshot: AgentViewSnapshot = {
    agents: [
      {
        label: `lab${evil}`,
        definition: `def${evil}`,
        state: "working",
        model: `m${evil}`,
        thinking: `t${evil}`,
        terminalId: `term${evil}`,
        sessionId: `sess${evil}`,
        task: `task${evil}`,
      },
    ],
    stale: false,
    unavailable: false,
    breadcrumb: [{ text: `crumb${evil}`, role: `r${evil}` }],
    ownTools: [`tool${evil}`],
  };
  const lines = renderStatusWidget({
    snapshot,
    local: "idle",
    settings: DEFAULTS.ui,
    now: 0,
    width: 400,
  });
  assert.ok(lines.length >= 2);
  for (const line of lines) {
    assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f]/u, JSON.stringify(line));
    assert.ok(!line.includes("title"), "OSC payload must be dropped");
  }
  assert.match(lines[1]!, /labred nextc1 end/u);
});

test("sanitizer negative control: without it the same strings carry control characters", () => {
  const raw = "lab\u001b[31m\nx\u009b31m";
  assert.match(raw, /[\u0000-\u001f\u007f-\u009f]/u);
  assert.doesNotMatch(sanitizeText(raw), /[\u0000-\u001f\u007f-\u009f]/u);
  assert.equal(sanitizeText(raw), "lab x");
});

test("an empty breadcrumb (the owner) renders the activity marker alone, not a '?' segment", () => {
  const base = { agents: [], stale: false, unavailable: false };
  const draw = (snapshot: AgentViewSnapshot) =>
    renderStatusWidget({
      snapshot,
      local: "idle",
      settings: DEFAULTS.ui,
      now: 0,
      width: 80,
    })[0]!;
  assert.equal(draw({ ...base, breadcrumb: [] }), "○");
  // Negative control: no breadcrumb at all keeps herdsman's "?" placeholder (fixture parity).
  assert.equal(draw(base), "○ ?");
});
