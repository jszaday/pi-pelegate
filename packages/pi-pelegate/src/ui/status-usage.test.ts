// The usage column and header total, nested rows, and the depth-first height collapse.

import assert from "node:assert/strict";
import test from "node:test";
import type { UsageTotals } from "@jszaday/pelegate/ports/records";
import type { AgentViewRow, AgentViewSnapshot } from "@jszaday/pelegate/ports/services";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import type { UsageDisplay } from "@jszaday/pelegate/settings/sections/ui";
import { boundedWidgetRows } from "./herdsman-presentation.ts";
import { renderStatusWidget } from "./status-render.ts";

const NOW = 1_000_000;
const USAGE: UsageTotals = {
  input: 8,
  output: 769,
  cacheRead: 51000,
  cacheWrite: 26000,
  cost: 0.157,
};

const row = (patch: Partial<AgentViewRow> = {}): AgentViewRow => ({
  label: "worker",
  state: "working",
  definition: "scout",
  startedAt: NOW - 65_000,
  model: "test/model",
  thinking: "high",
  contextPercent: 42,
  usage: USAGE,
  task: "TASKTEXT that is long enough to need its own room",
  ...patch,
});

const snap = (
  agents: AgentViewRow[],
  patch: Partial<AgentViewSnapshot> = {},
): AgentViewSnapshot => ({
  agents,
  breadcrumb: [],
  stale: false,
  unavailable: false,
  runStartedAt: NOW - 125_000,
  ...patch,
});

const draw = (
  snapshot: AgentViewSnapshot,
  opts: { width?: number; usageDisplay?: UsageDisplay; maxRows?: number } = {},
) =>
  renderStatusWidget({
    snapshot,
    local: "idle",
    settings: {
      ...DEFAULTS.ui,
      ...(opts.usageDisplay !== undefined ? { usageDisplay: opts.usageDisplay } : {}),
      ...(opts.maxRows !== undefined ? { statusWidgetMaxRows: opts.maxRows } : {}),
    },
    now: NOW,
    width: opts.width ?? 200,
  });

test("usage display: cost is the default, formatted like pi's footer", () => {
  assert.equal(DEFAULTS.ui.usageDisplay, "cost");
  const [header, line] = draw(snap([row()], { usage: USAGE }));
  assert.match(line!, /high {2}\$0\.157 {2}42%/);
  assert.match(header!, / · 2m 5s · \$0\.157/);
});

test("usage display: tokens, both and off", () => {
  const tokens = draw(snap([row()], { usage: USAGE }), { usageDisplay: "tokens" });
  assert.match(tokens[1]!, /↑8 ↓769 R51k W26k {2}42%/);
  assert.doesNotMatch(tokens[1]!, /\$/);
  assert.match(tokens[0]!, /· ↑8 ↓769 R51k W26k/);
  const both = draw(snap([row()]), { usageDisplay: "both" });
  assert.match(both[1]!, /↑8 ↓769 R51k W26k \$0\.157 {2}42%/);
  const off = draw(snap([row()]), { usageDisplay: "off" });
  assert.doesNotMatch(off.join("\n"), /\$|↑|↓/);
  // Negative control: off is the same layout as a row with no usage at all.
  assert.deepEqual(off, draw(snap([row({ usage: undefined })])));
});

test("usage display: unknown usage renders nothing, a known zero renders $0.000", () => {
  const lines = draw(
    snap([
      row({ label: "old", usage: undefined }),
      row({ label: "free", usage: { ...USAGE, cost: 0 } }),
    ]),
  );
  const old = lines.find((l) => l.includes("old"))!;
  const free = lines.find((l) => l.includes("free"))!;
  assert.doesNotMatch(old, /\$/);
  assert.match(free, /\$0\.000/);
  // No snapshot total: the header carries no usage segment.
  assert.doesNotMatch(draw(snap([row({ usage: undefined })]))[0]!, /\$/);
});

test("width pressure: task goes first, then elapsed, then usage, then context", () => {
  const firstGone: Record<string, number> = {};
  const tokens = { task: "TASKTEXT", elapsed: "1m 5s", usage: "$0.157", context: "42%" };
  for (let width = 200; width >= 10; width--) {
    const line = draw(snap([row()]), { width })[1]!;
    for (const [name, token] of Object.entries(tokens))
      if (firstGone[name] === undefined && !line.includes(token)) firstGone[name] = width;
  }
  const order = Object.entries(firstGone)
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);
  assert.deepEqual(order, ["task", "elapsed", "usage", "context"], JSON.stringify(firstGone));
});

test("header: the usage total is dropped before the run time", () => {
  const full = draw(snap([row()], { usage: USAGE }))[0]!;
  assert.match(full, /2m 5s · \$0\.157/);
  let sawRunWithoutTotal = false;
  for (let width = full.length; width > 0; width--) {
    const header = draw(snap([row()], { usage: USAGE }), { width })[0]!;
    assert.ok(!(header.includes("$0.157") && !header.includes("2m 5s")), header);
    if (header.includes("2m 5s") && !header.includes("$0.157")) sawRunWithoutTotal = true;
  }
  assert.ok(sawRunWithoutTotal, "some width keeps the run time without the total");
});

test("nested rows: a depth-3 chain renders three levels of tree connectors", () => {
  const lines = draw(
    snap([
      row({ label: "lead", task: "a" }),
      row({ label: "sub", parentLabel: "lead", task: "b" }),
      row({ label: "leaf", parentLabel: "sub", task: "c" }),
    ]),
  );
  assert.match(lines[1]!, /^└─ \S+ scout {2}lead/);
  assert.match(lines[2]!, /^ {3}└─ \S+ scout {2}sub/);
  assert.match(lines[3]!, /^ {6}└─ \S+ scout {2}leaf/);
});

test("height pressure: deeper rows collapse first into the '… more' line", () => {
  const agents = [
    row({ label: "a", task: "a" }),
    row({ label: "a1", parentLabel: "a", task: "a1" }),
    row({ label: "a1x", parentLabel: "a1", task: "a1x" }),
    row({ label: "b", task: "b" }),
    row({ label: "b1", parentLabel: "b", task: "b1" }),
  ];
  const lines = draw(snap(agents), { maxRows: 5 });
  const shown = lines.slice(1, -1).map((l) => /scout {2}(\S+)/.exec(l)?.[1]);
  // Three agent rows fit: both roots first, then the first child; the grandchild goes.
  assert.deepEqual(shown, ["a", "a1", "b"]);
  assert.equal(lines.at(-1), "… more");
  // Negative control: room for everyone keeps the grandchild.
  assert.ok(draw(snap(agents), { maxRows: 6 }).some((l) => /scout {2}a1x/.test(l)));
});

test("height pressure: rows without a depth keep herdsman's order (tail cut)", () => {
  const rows = ["a", "b", "c", "d"].map((text) => ({ text }));
  const kept = boundedWidgetRows([{ text: "header" }], rows, 4, 80).map((r) => r.text);
  assert.deepEqual(kept, ["header", "a", "b", "… more"]);
});

test("height pressure: connectors are drawn for the cut tree, not the full one", () => {
  const agents = [
    row({ label: "a", task: "a" }),
    row({ label: "a1", parentLabel: "a", task: "a1" }),
    row({ label: "a2", parentLabel: "a", task: "a2" }),
    row({ label: "a3", parentLabel: "a", task: "a3" }),
    row({ label: "b", task: "b" }),
  ];
  // Three agent rows fit: a, b and a1; a2 and a3 are cut, so a1 is now a's last child.
  const lines = draw(snap(agents), { maxRows: 5 });
  const line = (label: string) => lines.find((l) => new RegExp(`scout {2}${label}\\b`).test(l));
  assert.equal(line("a2"), undefined);
  assert.match(line("a1")!, /^│ {2}└─ /, lines.join("\n"));
  // The "… more" line follows at the top level, so the last shown root keeps herdsman's ├─.
  assert.match(line("b")!, /^├─ /);
  assert.equal(lines.at(-1), "… more");
  // Negative control: uncut, a1 is followed by its sibling a2.
  assert.match(
    draw(snap(agents)).find((l) => /scout {2}a1\b/.test(l))!,
    /^│ {2}├─ /,
  );
});

test("tasks column: a row with running background tasks shows a bounded cell; others show none", () => {
  const lines = draw(
    snap([
      row({ label: "busy", backgroundTasks: { count: 5, ids: ["bg1", "bg2", "bg3"] } }),
      row({ label: "quiet" }),
    ]),
  );
  const busy = lines.find((l) => l.includes("busy"))!;
  const quiet = lines.find((l) => l.includes("quiet"))!;
  assert.match(busy, /bg: bg1 bg2 \+3/);
  assert.doesNotMatch(quiet, /bg:/);
  // Negative control: without any tasks the column does not exist.
  assert.doesNotMatch(draw(snap([row()])).join("\n"), /bg:/);
});
