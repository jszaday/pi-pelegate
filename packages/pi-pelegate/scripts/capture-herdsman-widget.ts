// Regenerate test/fixtures/herdsman-widget/cases.json: run pi-herdsman's own StatusWidget on fixed
// agent states and record its lines next to the input, so src/ui/status-render.test.ts can compare
// pelegate's port against the original without needing herdsman at test time.
//
//   node scripts/capture-herdsman-widget.ts /path/to/pi-herdsman && npx oxfmt test/fixtures/herdsman-widget/cases.json
//
// Herdsman is loaded straight from its checkout. It has no node_modules
// of its own, so bare imports it makes (pi-tui, pi-coding-agent, pi-ai) resolve from this repo.
// Time (`Date.now`) is fixed and the theme wraps text in ANSI codes that name the colour, so the
// output is deterministic and the styling is compared too.

import { registerHooks } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  AgentViewRow,
  AgentViewSnapshot,
  LocalActivity,
} from "@jszaday/pelegate/ports/services";

export const NOW = 1_800_000_000_000;
const SECOND = 1000;
const MINUTE = 60 * SECOND;

export interface WidgetCase {
  name: string;
  width: number;
  now: number;
  local: LocalActivity;
  settings: { statusWidgetMaxRows: number; taskMaxChars: number; minTaskCols: number };
  // taskMaxChars and minTaskCols are fixed at herdsman's 80 and 16: herdsman cannot vary them.
  snapshot: AgentViewSnapshot;
  /** Filled in by this script from herdsman's output. */
  expected?: string[];
}

const SETTINGS = { statusWidgetMaxRows: 8, taskMaxChars: 80, minTaskCols: 16 };

const row = (label: string, patch: Partial<AgentViewRow> = {}): AgentViewRow => ({
  label,
  state: "working",
  definition: "worker",
  sessionId: `session-${label}`,
  startedAt: NOW - 5 * MINUTE,
  ...patch,
});

const fresh = (
  agents: AgentViewRow[],
  extra: Partial<AgentViewSnapshot> = {},
): AgentViewSnapshot => ({
  agents,
  stale: false,
  unavailable: false,
  runStartedAt: NOW - 90 * MINUTE,
  breadcrumb: [{ text: "owner", role: "owner" }],
  ...extra,
});

const detailed = (label: string, patch: Partial<AgentViewRow> = {}) =>
  row(label, {
    model: "anthropic/claude-sonnet-5-5",
    thinking: "high",
    contextPercent: 42,
    task: "refactor the parser and keep the public API stable",
    ...patch,
  });

const many = Array.from({ length: 12 }, (_, index) =>
  row(`agent-${String(index).padStart(2, "0")}`, {
    state: (["working", "blocked", "settling", "starting"] as const)[index % 4]!,
    task: `task number ${index}`,
  }),
);

export const CASES: WidgetCase[] = [
  { name: "working", width: 120, local: "working", snapshot: fresh([detailed("alpha")]) },
  {
    name: "blocked",
    width: 120,
    local: "blocked",
    snapshot: fresh([detailed("alpha", { state: "blocked", activeRequestId: "req-1" })]),
  },
  {
    name: "settling",
    width: 120,
    local: "idle",
    snapshot: fresh([detailed("alpha", { state: "settling" })]),
  },
  {
    name: "starting",
    width: 120,
    local: "unknown",
    snapshot: fresh([row("alpha", { state: "starting", task: undefined })]),
  },
  {
    name: "lost",
    width: 120,
    local: "idle",
    snapshot: fresh([detailed("alpha", { state: "lost" })]),
  },
  {
    name: "unknown",
    width: 120,
    local: "idle",
    snapshot: fresh([detailed("alpha", { state: "unknown" })]),
  },
  {
    name: "stale snapshot",
    width: 120,
    local: "idle",
    snapshot: fresh([detailed("alpha"), detailed("beta", { state: "blocked" })], {
      stale: true,
      refreshedAt: NOW - 3 * MINUTE,
    }),
  },
  {
    name: "unavailable",
    width: 120,
    local: "unknown",
    snapshot: { agents: [], stale: false, unavailable: true },
  },
  {
    name: "stale row with inactivity",
    width: 120,
    local: "working",
    snapshot: fresh([detailed("alpha", { stale: true, inactiveMs: 7 * MINUTE })]),
  },
  {
    name: "interrupt recovery overdue",
    width: 120,
    local: "working",
    snapshot: fresh([
      detailed("alpha", {
        interruptRecovery: {
          request_id: "req-9",
          phase: "awaiting_settlement",
          pending_ms: 2 * MINUTE,
          overdue: true,
        },
      }),
      detailed("beta", {
        interruptRecovery: {
          request_id: "req-10",
          phase: "awaiting_ack",
          pending_ms: 5 * SECOND,
          overdue: false,
        },
      }),
    ]),
  },
  {
    name: "idle owner with active agents",
    width: 120,
    local: "idle",
    snapshot: fresh([detailed("alpha"), detailed("beta", { state: "settling" })]),
  },
  {
    name: "parent and child tree",
    width: 120,
    local: "working",
    snapshot: fresh([
      row("root", { definition: "lead" }),
      row("kid-a", { parentLabel: "root", definition: "scout" }),
      row("kid-b", { parentLabel: "root", definition: "scout" }),
      row("grandkid", { parentLabel: "kid-a", definition: "reviewer", state: "blocked" }),
      row("cycle-a", { parentLabel: "cycle-b" }),
      row("cycle-b", { parentLabel: "cycle-a" }),
    ]),
  },
  {
    name: "many agents beyond the row cap",
    width: 100,
    local: "working",
    settings: { ...SETTINGS, statusWidgetMaxRows: 5 },
    snapshot: fresh(many),
  },
  {
    name: "row cap of one",
    width: 100,
    local: "working",
    settings: { ...SETTINGS, statusWidgetMaxRows: 1 },
    snapshot: fresh(many),
  },
  {
    name: "row cap of four",
    width: 100,
    local: "working",
    settings: { ...SETTINGS, statusWidgetMaxRows: 4 },
    snapshot: fresh(many),
  },
  {
    name: "narrow width",
    width: 44,
    local: "working",
    snapshot: fresh([detailed("alpha"), detailed("beta", { state: "lost" })]),
  },
  {
    name: "wide characters and control text",
    width: 90,
    local: "working",
    snapshot: fresh([
      row("日本語", { definition: "ワーカー", task: "調査\u0007して\n報告する" }),
      row("plain", { task: "line one\ttab\u0007bell" }),
    ]),
  },
  {
    name: "child breadcrumb with tools",
    width: 120,
    local: "working",
    snapshot: {
      agents: [],
      stale: false,
      unavailable: false,
      identityOnly: true,
      breadcrumb: [
        { text: "owner", role: "owner" },
        { text: "lead alpha", role: "lead" },
        { text: "scout beta", role: "scout" },
      ],
      ownTools: ["read", "grep", "delegate_agent", "await_owner"],
    },
  },
  {
    name: "child breadcrumb narrow and tool list cut",
    width: 52,
    local: "idle",
    snapshot: {
      agents: [],
      stale: false,
      unavailable: false,
      identityOnly: true,
      breadcrumb: [
        { text: "owner", role: "owner" },
        { text: "lead alpha", role: "lead" },
        { text: "scout beta with a long name", role: "scout" },
      ],
      ownTools: ["read", "grep", "delegate_agent", "await_owner"],
    },
  },
  {
    name: "child before first refresh",
    width: 80,
    local: "unknown",
    snapshot: {
      agents: [],
      stale: false,
      unavailable: true,
      identityOnly: true,
      breadcrumb: [{ text: "?" }, { text: "scout beta", role: "scout" }],
      ownTools: [],
    },
  },
].map((entry) => ({ settings: SETTINGS, now: NOW, ...entry })) as WidgetCase[];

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

/** pelegate's row shape back to herdsman's StatusAgent (terminalId was paneId). */
function toHerdsman(snapshot: AgentViewSnapshot) {
  const { runStartedAt, agents, ...rest } = snapshot;
  return {
    ...rest,
    ...(runStartedAt === undefined ? {} : { herdRunStartedAt: runStartedAt }),
    agents: agents.map(({ terminalId, ...agent }) => ({
      ...agent,
      ...(terminalId === undefined ? {} : { paneId: terminalId }),
    })),
  };
}

async function main(): Promise<void> {
  const arg = process.argv[2];
  if (!arg) {
    throw new Error(
      "no pi-herdsman checkout given: run `node scripts/capture-herdsman-widget.ts /path/to/pi-herdsman`",
    );
  }
  const herdsman = resolve(arg);
  const root = fileURLToPath(new URL("../", import.meta.url));
  registerHooks({
    resolve(specifier, context, next) {
      try {
        return next(specifier, context);
      } catch (error) {
        if (specifier.startsWith(".") || specifier.startsWith("node:") || specifier.startsWith("/"))
          throw error;
        return next(specifier, { ...context, parentURL: pathToFileURL(`${root}x.ts`).href });
      }
    },
  });
  const presentation = (await import(`${herdsman}/extension/presentation.ts`)) as {
    createStatusWidget(
      invalidate: () => void,
      theme: unknown,
      onFocus: undefined,
      getMaxRows: () => number,
      getGit: undefined,
      getLocal: () => LocalActivity,
    ): {
      setSnapshot(snapshot: unknown): void;
      render(width: number): string[];
      dispose(): void;
    };
  };
  const realNow = Date.now;
  const captured = CASES.map((entry) => {
    Date.now = () => entry.now;
    const widget = presentation.createStatusWidget(
      () => {},
      theme,
      undefined,
      () => entry.settings.statusWidgetMaxRows,
      undefined,
      () => entry.local,
    );
    try {
      widget.setSnapshot(toHerdsman(entry.snapshot));
      return { ...entry, expected: widget.render(entry.width) };
    } finally {
      widget.dispose();
      Date.now = realNow;
    }
  });
  const out = fileURLToPath(
    new URL("../test/fixtures/herdsman-widget/cases.json", import.meta.url),
  );
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    `${JSON.stringify({ source: "pi-herdsman StatusWidget.render", cases: captured }, null, 2)}\n`,
  );
  console.log(`wrote ${captured.length} cases to ${out}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
